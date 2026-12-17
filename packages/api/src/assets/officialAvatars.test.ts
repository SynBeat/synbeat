import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { officialAvatarAsset, officialAvatars } from './officialAvatars.js'

describe('compact official avatars', () => {
  it.each([['assistant', '01-original'], ['researcher', '02-mint'], ['reviewer', '04-dusk']] as const)('references the exact bundled %s image', (key, file) => {
    const data = officialAvatars[key]
    expect(officialAvatarAsset(data)).toBe(key)
    const bundled = readFileSync(new URL(`../../../team/public/avatars/synbeat/${file}.png`, import.meta.url))
    expect(Buffer.from(data.split(',')[1], 'base64').equals(bundled)).toBe(true)
  })
  it('does not replace a custom avatar with an official identity', () => {
    expect(officialAvatarAsset('data:image/png;base64,custom')).toBeUndefined()
    expect(officialAvatarAsset(null)).toBeUndefined()
  })
})
