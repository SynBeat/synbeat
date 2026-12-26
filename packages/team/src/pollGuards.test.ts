import { describe, expect, it } from 'vitest'
import { sameContent } from './pollGuards'

describe('sameContent', () => {
  it('accepts the same object and an equal copy, however deeply it is nested', () => {
    const first = { items: [{ id: 'a', state: 'running', snapshot: { output: 'x', events: [1, 2] } }], available: true }
    expect(sameContent(first, first)).toBe(true)
    expect(sameContent(first, structuredClone(first))).toBe(true)
    expect(sameContent([], [])).toBe(true)
    expect(sameContent(undefined, undefined)).toBe(true)
  })
  it('rejects any changed value, order or added field', () => {
    const base = { items: [{ id: 'a', state: 'running', snapshot: { output: 'x', events: [1, 2] } }], available: true }
    expect(sameContent(base, { ...base, available: false })).toBe(false)
    expect(sameContent(base, { items: [{ ...base.items[0], state: 'completed' }], available: true })).toBe(false)
    expect(sameContent(base, { items: [{ ...base.items[0], snapshot: { output: 'y', events: [1, 2] } }], available: true })).toBe(false)
    expect(sameContent(base, { items: [{ ...base.items[0], snapshot: { output: 'x', events: [2, 1] } }], available: true })).toBe(false)
    expect(sameContent(base, { items: [{ ...base.items[0], request_message_id: 'm1' }], available: true })).toBe(false)
    expect(sameContent(base, { items: [base.items[0], { ...base.items[0], id: 'b' }], available: true })).toBe(false)
    expect(sameContent([], {})).toBe(false)
  })
})
