import { runtimeCatalogEntry } from '@synbeat/types'
import { HttpError, type AuthUserRow } from '@synbeat/core'
import { canUseLlmProvider } from '../routes/llm.js'
import { validateAvatarDataUrl } from '../avatar.js'
import { assertOfficialModelSelection } from './officialModelService.js'

/** Shared validation for manual creation and the team steward. */
export function prepareAgentCreation(db: { listAgents(): any[]; getLlmProvider(id: string): any }, user: AuthUserRow, body: Record<string, any>) {
  const name = typeof body.name === 'string' ? body.name.trim() : ''
  if (!name) throw new HttpError(400, 'name is required')
  if (name.length > 80) throw new HttpError(422, '智能体名称不能超过 80 字。')
  const duplicate = db.listAgents().find((agent) => agent.name === name)
  if (duplicate) throw new HttpError(422, `已存在名为「${name}」的智能体（${duplicate.harnessKind}），组织内智能体名称不能重复，请换一个名字。`)
  const harnessKind = body.harness_kind || body.harnessKind || 'pi'
  if (!runtimeCatalogEntry(harnessKind) && harnessKind !== 'custom') throw new HttpError(400, `Invalid harness_kind: ${harnessKind}`)
  const llmProvider = String(body.llm_provider || body.llmProvider || '').trim()
  const llmModel = String(body.llm_model || body.llmModel || '').trim()
  if (llmProvider) {
    const provider = db.getLlmProvider(llmProvider)
    if (!canUseLlmProvider(provider, user)) throw new HttpError(403, '无权使用该模型凭证。')
    if (llmModel && provider?.organizationId) {
      try { assertOfficialModelSelection(provider.organizationId, provider.id, llmModel) }
      catch (error) { if (error instanceof HttpError) throw error }
    }
  }
  return { id: body.id || `agent-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`, name, harnessKind, avatarDataUrl: validateAvatarDataUrl(body.avatar_data_url ?? body.avatarDataUrl ?? null), harnessConfigJson: JSON.stringify(body.harness_config || body.harnessConfig || {}), llmProvider, llmModel, capabilitiesJson: JSON.stringify(body.capabilities || []), createdBy: user.username }
}
