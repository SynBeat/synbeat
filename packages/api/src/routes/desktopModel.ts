import {MAX_MODEL_REQUEST_BYTES,modelCapabilities,modelRequestByteLimit} from '@synbeat/types'
import { Hono } from 'hono'
import { organizationIdForUser, requireUser } from '../middleware/auth.js'
import { canUseLlmProvider } from './llm.js'
import { isAllowedModelProviderHost, readRuntimeSecurityConfig } from '../config.js'
import { modelUpstreamUrl } from '../services/modelUpstreamUrl.js'
import { beginModelUsage, endModelUsage, observeModelResponse, privateUsageIdentity, type UsageContext } from '../services/modelUsageService.js'
import { limitOfficialModelRequest } from '../services/officialModelService.js'

/** Credential broker only: does not create cloud Agent/Session/Run or save model bodies. */
export function createDesktopModelRoutes(db: { forOrganization?(id: string, viewerId?: number): { getLlmProvider(id: string): any }; getLlmProvider(id: string): any }, transport: typeof fetch = fetch, authorizedUsage?: UsageContext, authorizedModel?: string, authorizeProvider?: (providerId: string) => boolean) {
  const router = new Hono()
  router.post('/:providerId/:family', async c => {
    const user = requireUser(c)
    if (user.token_use === 'worker') return c.json({ detail: 'User authentication required.' }, 403)
    const provider = (db.forOrganization?.(organizationIdForUser(user), user.id) || db).getLlmProvider(c.req.param('providerId'))
    if (!provider?.enabled || !provider.apiKey || (!canUseLlmProvider(provider,user) && !authorizeProvider?.(provider.id))) return c.json({ detail: '模型服务不可用。' },404)
    const paths: Record<string,string> = { chat: 'chat/completions', responses: 'responses', messages: 'v1/messages' }
    const path = paths[c.req.param('family')]
    const query = new URL(c.req.url).search
    if (!path || (query && (c.req.param('family') !== 'messages' || query !== '?beta=true'))) return c.json({ detail: '不支持此模型操作。' },422)
    const chunks: Uint8Array[] = []
    let size = 0
    const reader = c.req.raw.body?.getReader()
    try {
      if (reader) while (true) {
        const next = await reader.read()
        if (next.done) break
        size += next.value.byteLength
        if (size > MAX_MODEL_REQUEST_BYTES) { await reader.cancel(); return c.json({ detail: '模型请求过大。' },413) }
        chunks.push(next.value)
      }
    } catch { return c.json({ detail: '模型请求已中断。' },400) }
    finally { reader?.releaseLock() }
    const input = new Uint8Array(size)
    let offset = 0
    for (const chunk of chunks) { input.set(chunk,offset); offset += chunk.length }
    let body: Record<string,unknown>
    try { body = JSON.parse(new TextDecoder().decode(input)); if (!body || typeof body !== 'object' || Array.isArray(body) || typeof body.model !== 'string' || !body.model || body.model.length > 256) throw new Error() }
    catch { return c.json({ detail: '模型请求格式无效。' },422) }
    if (authorizedModel && body.model !== authorizedModel) return c.json({ detail: '模型不在本轮授权内。' },403)
    if(input.byteLength>modelRequestByteLimit(modelCapabilities(provider.modelCapabilitiesJson)[String(body.model)]?.imageInput))return c.json({error:{message:'模型请求过大，请检查图片大小及该模型的图片能力设置。',type:'invalid_request_error'}},413)
    let target: URL
    try { target = modelUpstreamUrl(provider.kind,provider.baseUrl,path) } catch { return c.json({ detail: '模型服务地址无效。' },502) }
    if (target.username || target.password || target.search || target.hash || !(target.protocol === 'https:' || (process.env.NODE_ENV !== 'production' && target.protocol === 'http:' && ['127.0.0.1','localhost'].includes(target.hostname))) || !isAllowedModelProviderHost(target.hostname,readRuntimeSecurityConfig())) return c.json({ detail: '模型服务地址未获准。' },403)
    target.search = query
    const headers = new Headers({ 'Content-Type':'application/json' })
    for (const key of ['accept','anthropic-version','anthropic-beta']) { const value = c.req.header(key); if (value) headers.set(key,value) }
    headers.set(provider.kind === 'anthropic' ? 'x-api-key' : 'authorization',provider.kind === 'anthropic' ? provider.apiKey : `Bearer ${provider.apiKey}`)
    const limitedInput = limitOfficialModelRequest(provider.organizationId || organizationIdForUser(user), provider.id, input, c.req.param('family'))
    const usageId = beginModelUsage(authorizedUsage || { organizationId: organizationIdForUser(user), userId: user.id, ...privateUsageIdentity(c.req.header('x-synbeat-run-id'), c.req.header('x-synbeat-agent-id')) }, provider, String(body.model))
    try {
      const response = await transport(target,{ method:'POST',headers,body:limitedInput,redirect:'error', signal:AbortSignal.any([c.req.raw.signal,AbortSignal.timeout(300_000)]) })
      return observeModelResponse(new Response(response.body,{ status:response.status,headers:{ 'Content-Type': response.headers.get('content-type') || 'application/json','Cache-Control':'no-store','X-Accel-Buffering':'no' } }), usageId, c.req.param('family'))
    } catch { endModelUsage(usageId, 'failed'); return c.json({ detail: '模型服务请求失败。' },502) }
  })
  return router
}
