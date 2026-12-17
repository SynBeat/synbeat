import { describe, expect, it } from 'vitest'
import { ConditionSyntaxError, evaluateEdgeCondition, validateEdgeCondition } from './conditions.js'

describe('edge conditions', () => {
  const context = { route: '通过', variables: { amount: 12000, approved: true, nested: { score: 88 } } }

  it('preserves legacy route matching', () => {
    expect(evaluateEdgeCondition('通过', context)).toBe(true)
    expect(evaluateEdgeCondition('打回', context)).toBe(false)
  })

  it('evaluates typed variables and boolean composition safely', () => {
    expect(evaluateEdgeCondition('amount >= 10000 && approved == true', context)).toBe(true)
    expect(evaluateEdgeCondition('variables.nested.score < 60 || route == "通过"', context)).toBe(true)
    expect(evaluateEdgeCondition('missing == true', context)).toBe(false)
  })

  it('rejects malformed expressions and unsafe property paths', () => {
    expect(() => validateEdgeCondition('amount >')).toThrow(ConditionSyntaxError)
    expect(evaluateEdgeCondition('variables.__proto__.polluted == true', context)).toBe(false)
  })
})
