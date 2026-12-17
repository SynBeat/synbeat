import { randomUUID } from 'node:crypto'
import { runtimeCatalogEntry } from '@synbeat/types'
import { LocalDataError, type PrivateAgentProfile } from './privateStore.js'

function text(value: unknown, maximum: number, label: string) {
  if (typeof value !== 'string' || value.length > maximum) throw new LocalDataError(422, `${label}无效。`)
  return value.trim()
}
function avatar(value: unknown): string | null {
  if (value === null || value === '') return null
  if (typeof value !== 'string') throw new LocalDataError(422, '头像格式无效。')
  const match = /^data:image\/(png|jpeg|webp);base64,([A-Za-z0-9+/]+={0,2})$/.exec(value)
  if (!match || match[2].length > 88_000) throw new LocalDataError(422, '请选择小于 64 KB 的 PNG、JPEG 或 WebP 图片。')
  const bytes = Buffer.from(match[2], 'base64')
  const valid = match[1] === 'png' ? bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
    : match[1] === 'jpeg' ? bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[bytes.length - 2] === 0xff && bytes[bytes.length - 1] === 0xd9
      : bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP'
  if (!valid || bytes.length > 64_000 || bytes.toString('base64') !== match[2]) throw new LocalDataError(422, '头像图片无效或过大。')
  return value
}
export function privateAgentProfile(input: Record<string, unknown>, owner: string, existing?: PrivateAgentProfile): PrivateAgentProfile {
  const now = new Date().toISOString()
  const profile: PrivateAgentProfile = existing ? { ...existing, updatedAt: now, revision: existing.revision + 1 } : {
    id: `agent-${randomUUID()}`, name: '', harnessKind: 'pi', harnessConfigJson: '{}', llmProvider: '', llmModel: '', capabilitiesJson: '[]', avatarDataUrl: null, createdBy: owner, createdAt: now, updatedAt: now, revision: 1,
  }
  if ('name' in input) profile.name = text(input.name, 80, '名称')
  if (!profile.name) throw new LocalDataError(422, '名称不能为空。')
  if ('harness_kind' in input) {
    const kind = text(input.harness_kind, 80, '运行方式')
    if (!runtimeCatalogEntry(kind) && kind !== 'custom') throw new LocalDataError(422, '不支持该运行方式。')
    profile.harnessKind = kind
  }
  if ('harness_config' in input) {
    if (!input.harness_config || typeof input.harness_config !== 'object' || Array.isArray(input.harness_config)) throw new LocalDataError(422, '智能体配置无效。')
    const config = JSON.stringify(input.harness_config)
    if (config.length > 256_000) throw new LocalDataError(422, '智能体配置过长。')
    profile.harnessConfigJson = config
  }
  if ('llm_provider' in input) profile.llmProvider = text(input.llm_provider, 256, '模型服务')
  if ('llm_model' in input) profile.llmModel = text(input.llm_model, 256, '模型')
  if ('avatar_data_url' in input) profile.avatarDataUrl = avatar(input.avatar_data_url)
  return profile
}

/** Import once; future Hub reads must not replace a local edit or resurrect a deleted profile. */
export function importPrivateAgent(value: Record<string, unknown>, owner: string): PrivateAgentProfile {
  let config: unknown, capabilities: unknown
  try { config = JSON.parse(String(value.harnessConfigJson || '{}')); capabilities = JSON.parse(String(value.capabilitiesJson || '[]')) }
  catch { throw new LocalDataError(422, '原智能体配置无效。') }
  if (typeof value.id !== 'string' || !value.id || value.id.length > 256 || !Array.isArray(capabilities) || JSON.stringify(capabilities).length > 64_000) throw new LocalDataError(422, '原智能体信息无效。')
  const profile = privateAgentProfile({ name: value.name, harness_kind: value.harnessKind || 'pi', harness_config: config, llm_provider: value.llmProvider || '', llm_model: value.llmModel || '', avatar_data_url: value.avatarDataUrl || null }, owner)
  return { ...profile, id: value.id, ...(typeof value.nativeRuntimeConnectionId === 'string' || value.nativeRuntimeConnectionId === null ? { nativeRuntimeConnectionId: value.nativeRuntimeConnectionId } : {}), capabilitiesJson: JSON.stringify(capabilities), createdAt: typeof value.createdAt === 'string' ? value.createdAt : profile.createdAt }
}

/** Collaboration identity + initial runtime choices only. Private instructions and assets stay private. */
export function collaborationIdentity(profile: PrivateAgentProfile) {
  return { id: profile.id, name: profile.name, avatar_data_url: profile.avatarDataUrl, harness_kind: profile.harnessKind, llm_provider: profile.llmProvider, llm_model: profile.llmModel }
}
