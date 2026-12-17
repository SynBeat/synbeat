import { expect, it } from 'vitest'
import { templateMembers, avatarPresets, presetAvatar, avatarImage, defaultAvatar, findAvatarParticipant, resolveAvatarAsset } from './avatarAssets'

it('uses the three template roles for market tiles and details regardless of installation', () => {
  const members = ['A', 'B', 'C'].map(name => ({ name, description: '', role: 'member', avatar_data_url: name }))
  const card = { id: 'review', members, installation: { available: true }, avatar_members: [
    {kind:'human' as const,id:'owner',name:'Owner'}, ...members.map(m=>({...m,kind:'agent' as const,id:m.name})),
  ] }
  expect(templateMembers(card).map(m=>m.avatar_data_url)).toEqual(['A','B','C'])
  expect(templateMembers({ ...card, members: undefined, roles:['A','B','C'] })).toEqual(templateMembers(card).map((m,i)=>({...m,role:i?'member':'steward'})))
})

it('resolves bundled identities without fetching image bytes in a list response', () => {
  expect(resolveAvatarAsset('assistant', null)).toContain('avatars/synbeat/01-original.png')
  expect(resolveAvatarAsset('researcher', null)).toContain('avatars/synbeat/02-mint.png')
  expect(resolveAvatarAsset('reviewer', null)).toContain('avatars/synbeat/04-dusk.png')
})
it('preserves custom images and rejects unrecognized asset names', () => {
  const custom = 'data:image/png;base64,custom'
  expect(resolveAvatarAsset(undefined, custom)).toBe(custom)
  expect(resolveAvatarAsset('../../other', custom)).toBe(custom)
  expect(resolveAvatarAsset('toString', custom)).toBe(custom)
  expect(resolveAvatarAsset('assistant', custom)).toBe(custom)
})

it('uses the same default for raw and conversation-prefixed identity IDs', () => {
  for (const kind of ['human', 'agent'] as const) {
    expect(avatarImage(kind, `${kind}:stable-id`)).toBe(defaultAvatar(kind, 'stable-id'))
    expect(avatarImage(kind, 'stable-id', null)).toBe(defaultAvatar(kind, 'stable-id'))
  }
})

it('keeps custom and bundled identities across list, member and message forms', () => {
  const custom = 'data:image/png;base64,custom'
  expect(avatarImage('agent', 'agent:stable-id', custom)).toBe(avatarImage('agent', 'stable-id', custom))
  expect(avatarImage('agent', 'stable-id', null, 'researcher')).toBe(resolveAvatarAsset('researcher', null))
})

it('keeps a colleague’s default avatar across organization directories and messages', () => {
  expect(avatarImage('human', 'human:org-one~stable-id')).toBe(avatarImage('human', 'stable-id'))
  expect(avatarImage('human', 'org-two~stable-id')).toBe(avatarImage('human', 'stable-id'))
})

it('matches message authors by stable identity and does not borrow a same-name avatar', () => {
  const first = { id: 'agent:first', name: '研究员' }, second = { id: 'agent:second', name: '研究员' }
  expect(findAvatarParticipant([first, second], 'second', '旧名字')).toBe(second)
  expect(findAvatarParticipant([first, second], undefined, '研究员')).toBeUndefined()
  expect(findAvatarParticipant([first], 'deleted-agent', '研究员')).toBeUndefined()
})

it('supports human messages from legacy username-based senders', () => {
  const bob = { id: 'bob-id', name: 'bob' }
  expect(findAvatarParticipant([bob], 'BOB', 'BOB')).toBe(bob)
  expect(findAvatarParticipant([bob], 'bob-id', '旧名字')).toBe(bob)
  expect(findAvatarParticipant([bob], undefined, 'BOB')).toBe(bob)
})

it('ships twenty distinct local SynBeat presets', () => {
  const paths = avatarPresets.map(([file]) => presetAvatar(file))
  expect(new Set(paths).size).toBe(20)
  for (const path of paths) expect(path).toContain('avatars/synbeat/')
})
