import { describe, expect, it } from 'vitest'
import { roomInvitationCode, roomInvitationLink } from './roomInvitationLink'

describe('room invitation links', () => {
  const code = 'abcdefghijklmnopABCDEFGHIJKLMNOP'
  it('accepts a pasted token, fragment or full link', () => {
    for (const input of [code, ` ${code} `, `#join_room=${code}`, `https://team.example/app#join_room=${code}&view=home`]) expect(roomInvitationCode(input)).toBe(code)
  })
  it('ignores unrelated URLs and fragments', () => {
    for (const input of ['', '#', '#view=home', 'https://team.example/', 'not-a-token']) expect(roomInvitationCode(input)).toBe('')
  })
  it('shares only the page and fragment, without account parameters or credentials', () => {
    const link = roomInvitationLink(code, 'https://user:pass@team.example/app?access_token=private#view=home')
    expect(link).toBe(`https://team.example/app#join_room=${code}`)
    expect(roomInvitationLink(code, 'file:///app/index.html')).toBe('')
  })
})
