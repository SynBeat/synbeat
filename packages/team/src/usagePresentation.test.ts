import { describe, expect, it } from 'vitest'
import { usageRange } from './usagePresentation'

describe('viewer calendar usage ranges', () => {
  it('uses the current calendar month and includes the entire current day', () => {
    const result = usageRange('month', new Date(2026, 9, 28, 23, 59))
    expect(new Date(result.from)).toEqual(new Date(2026, 9, 1))
    expect(new Date(result.to)).toEqual(new Date(2026, 9, 29))
    expect(result.timezone).toBeTruthy()
  })
  it('counts seven calendar days across a year boundary rather than adding seven to today', () => {
    const result = usageRange('7d', new Date(2026, 0, 3, 18))
    expect(new Date(result.from)).toEqual(new Date(2025, 11, 28))
    expect(new Date(result.to)).toEqual(new Date(2026, 0, 4))
  })
})
