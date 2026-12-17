import {modelCapabilities,modelRequestByteLimit,MAX_MODEL_REQUEST_BYTES} from '@synbeat/types'
import { modelUpstreamUrl } from '../services/modelUpstreamUrl.js'
import { getDatabase, memberships, runGrants, runs } from '@synbeat/core'
import { decodeRunGrantCapability, verifySignedRunGrant } from '@synbeat/security'
import { and, eq } from 'drizzle-orm'
import { HubDatabaseAdapter } from '../db/adapter.js'
import { Hono } from 'hono'
import { isAllowedModelProviderHost, readRuntimeSecurityConfig } from '../config.js'
import { beginModelUsage, endModelUsage, observeModelResponse, usageContextForRun } from '../services/modelUsageService.js'
import { isOfficialModelProvider, limitOfficialModelRequest } from '../services/officialModelService.js'

const router = new Hono()
const forwardedHeaders = ['content-type', 'accept', 'anthropic-version', 'anthropic-beta']

router.all('/:providerId/*', async (c) => {
  const authorization = c.req.header('authorization') || ''
  const capability = authorization.startsWith('Bearer ') ? authorization.slice(7) : (c.req.header('x-api-key') || '')
  if (!capability) return c.json({ error: 'RunGrant capability required' }, 401)
  let grant
  try { grant = decodeRunGrantCapability(capability) } catch { return c.json({ error: 'Invalid RunGrant capability' }, 401) }
  if (!verifySignedRunGrant(grant)) return c.json({ error: 'Expired or invalid RunGrant capability' }, 401)
  const db = getDatabase()
  const persisted = db.select().from(runGrants).where(and(eq(runGrants.organizationId, grant.payload.organizationId), eq(runGrants.runId, grant.payload.runId))).get()
  const run = db.select().from(runs).where(and(eq(runs.organizationId, grant.payload.organizationId), eq(runs.id, grant.payload.runId))).get()
  if (!persisted || persisted.status !== 'issued' || persisted.payloadDigest !== grant.payloadDigest || run?.state !== 'running') {
    return c.json({ error: 'RunGrant is no longer active' }, 403)
  }
  const context = usageContextForRun(grant.payload.organizationId, grant.payload.runId)
  if (context && !db.select({id: memberships.id}).from(memberships).where(and(eq(memberships.organizationId, grant.payload.organizationId), eq(memberships.userId, context.userId), eq(memberships.status, 'active'))).get()) return c.json({error:'成员资格已失效。'},403)
  const provider = new HubDatabaseAdapter(db, grant.payload.organizationId, context?.userId).getLlmProvider(c.req.param('providerId'))
  if (!provider?.enabled || !provider.baseUrl || !provider.apiKey) return c.json({ error: 'Model provider unavailable' }, 404)
  const providerGrant = grant.payload.secrets.find((item) => item.alias === `model-provider:${provider.id}`)
  if (!providerGrant) return c.json({ error: 'Model provider is not authorized by RunGrant' }, 403)
  let target: URL
  try {
    const marker = `/${encodeURIComponent(provider.id)}/`
    const markerAt = c.req.path.lastIndexOf(marker)
    if (markerAt < 0) throw new Error('Model Gateway route has no upstream path.')
    target = modelUpstreamUrl(provider.kind, provider.baseUrl, c.req.path.slice(markerAt + marker.length))
    target.search = new URL(c.req.url).search
  } catch { return c.json({ error: 'Model provider URL is invalid' }, 502) }
  const runtimeSecurity = readRuntimeSecurityConfig()
  const secureTransport = target.protocol === 'https:' || (process.env.NODE_ENV !== 'production' && target.protocol === 'http:' && ['127.0.0.1', 'localhost'].includes(target.hostname))
  if (!secureTransport
    || !providerGrant.allowedHosts.includes(target.hostname)
    || !isAllowedModelProviderHost(target.hostname, runtimeSecurity)) {
    return c.json({ error: 'Model provider destination is not authorized by RunGrant' }, 403)
  }
  const headers = new Headers()
  for (const name of forwardedHeaders) { const value = c.req.header(name); if (value) headers.set(name, value) }
  if (provider.kind === 'anthropic') headers.set('x-api-key', provider.apiKey)
  else headers.set('authorization', `Bearer ${provider.apiKey}`)
  let body: ArrayBuffer | undefined = ['GET', 'HEAD'].includes(c.req.method) ? undefined : await c.req.arrayBuffer()
  if (body && body.byteLength > MAX_MODEL_REQUEST_BYTES) return c.json({ error: 'Model request body is too large' }, 413)
  let model = ''
  try { model = String(JSON.parse(new TextDecoder().decode(body)).model || '') } catch { /* Non-generation model operations do not carry usage. */ }
  if(body&&body.byteLength>modelRequestByteLimit(modelCapabilities(provider.modelCapabilitiesJson)[model]?.imageInput))return c.json({error:'模型请求过大，请检查图片大小及模型图片能力配置。'},413)
  if (body) body = limitOfficialModelRequest(provider.organizationId, provider.id, body, target.pathname.endsWith('/responses') ? 'responses' : 'chat')
  if (isOfficialModelProvider(provider.organizationId, provider.id) && !context) return c.json({ error: '内测模型需要可归属到用户的执行记录。' }, 403)
  const usageId = model && context ? beginModelUsage(context, provider, model) : null
  let response: Response
  try { response = await fetch(target, { method: c.req.method, headers, body, redirect: 'error' }) }
  catch { if (usageId) endModelUsage(usageId, 'failed'); return c.json({ error: 'Model provider request failed' }, 502) }
  const outgoing = new Headers()
  for (const name of ['content-type', 'cache-control', 'retry-after', 'x-request-id']) { const value = response.headers.get(name); if (value) outgoing.set(name, value) }
  const result = new Response(response.body, { status: response.status, headers: outgoing })
  return usageId ? observeModelResponse(result, usageId, target.pathname.endsWith('/messages') ? 'messages' : target.pathname.endsWith('/responses') ? 'responses' : 'chat') : result
})

export default router
