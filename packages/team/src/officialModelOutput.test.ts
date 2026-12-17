import { expect, it } from 'vitest'
import { officialModelOutput } from './officialModelOutput'

it('caps the initial default at the deployment ceiling', () => {
  expect(officialModelOutput({ max_output_tokens_ceiling: 4096 }).outputTokens).toBe(4096)
})

it('caps a saved budget after the deployment ceiling drops', () => {
  expect(officialModelOutput({ max_output_tokens: 16384, max_output_tokens_ceiling: 2048 }).outputTokens).toBe(2048)
})

it('preserves lower budgets and falls back to the default for older responses', () => {
  expect(officialModelOutput({ max_output_tokens: 2048, max_output_tokens_ceiling: 4096 }).outputTokens).toBe(2048)
  expect(officialModelOutput({}).outputTokens).toBe(8192)
})
