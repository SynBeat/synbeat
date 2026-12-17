import type { OfficialTemplateCard } from './api'
import { directoryEntry } from './organizationContext'

const assets: Record<string, string> = { assistant: '01-original', researcher: '02-mint', reviewer: '04-dusk' }
export const avatarPresets = [
  ['01-original', '原色'],
  ['02-mint', '薄荷'],
  ['03-berry', '莓果'],
  ['04-dusk', '暮色'],
  ['05-lagoon', '浅湾'],
  ['06-peach', '蜜桃'],
  ['07-orchid', '兰花'],
  ['08-forest', '森林'],
  ['09-citrus', '柑橘'],
  ['10-cocoa', '可可'],
  ['11-arctic', '冰川'],
  ['12-plum', '梅子'],
  ['13-poppy', '虞美人'],
  ['14-jade', '翡翠'],
  ['15-steel', '钢蓝'],
  ['16-iris', '鸢尾'],
  ['17-melon', '青瓜'],
  ['18-sand', '沙丘'],
  ['19-neon', '霓虹'],
  ['20-rose', '玫瑰'],
] as const
/** Market portraits always describe template roles, even after installation. */
export function templateMembers(card: Pick<OfficialTemplateCard, 'id' | 'members' | 'avatar_members'> & { roles?: string[] }) {
  const portraits = card.avatar_members?.filter(member => member.kind === 'agent')
  const roles = card.members ?? card.roles?.map((name, index) => ({
    name, description: '', role: index === 0 ? 'steward' : 'member',
    avatar_data_url: portraits?.[index]?.avatar_data_url,
  })) ?? []
  return roles.map((member, index) => ({ ...member, kind: 'agent' as const, id: `${card.id}:${index}` }))
}

export function presetAvatar(file: string) {
  return `${import.meta.env.BASE_URL}avatars/synbeat/${file}.png`
}
export function avatarIdentity(id: string) {
  return directoryEntry(id.replace(/^(human|agent):/, '')).id
}
export function defaultAvatar(kind: 'human' | 'agent', id: string) {
  let hash = kind === 'agent' ? 1 : 0
  for (const char of avatarIdentity(id)) hash = ((hash << 5) - hash + char.charCodeAt(0)) | 0
  return presetAvatar(avatarPresets[Math.abs(hash) % avatarPresets.length][0])
}
export function resolveAvatarAsset(asset: string | undefined, original: string | null | undefined) {
  const file = asset && Object.hasOwn(assets, asset) ? assets[asset] : undefined
  return original || (file ? presetAvatar(file) : original)
}
export function avatarImage(kind: 'human' | 'agent', id: string, original?: string | null, asset?: string) {
  return resolveAvatarAsset(asset, original) || defaultAvatar(kind, id)
}

/** IDs disambiguate renamed or same-name agents. Names are only a legacy fallback. */
export function findAvatarParticipant<T extends { id: string; name: string }>(people: readonly T[], id: string | undefined, name: string): T | undefined {
  if (id) {
    const exact = people.find(person => avatarIdentity(person.id) === avatarIdentity(id))
    if (exact) return exact
    // Human message sender_id historically contained the username.
    if (id.toLowerCase() !== name.toLowerCase()) return undefined
  }
  const matches = people.filter(person => person.name.toLowerCase() === name.toLowerCase())
  return matches.length === 1 ? matches[0] : undefined
}
