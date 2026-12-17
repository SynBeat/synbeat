import { expect, it } from 'vitest'
import { missingSubagentResults } from './agentTurnPresentation'
it('does not render Pi batch children twice after individual history cards are restored', () => {
  const children = ['A','B','C'].map(id => ({id,label:id,status:'completed',output:'done'}))
  const batch = JSON.stringify({results:children})
  expect(missingSubagentResults(batch,new Set(['A','B','C']))).toEqual([])
  expect(missingSubagentResults(batch,new Set(['A']))).toEqual(children.slice(1))
  expect(missingSubagentResults(batch,new Set())).toEqual(children)
  expect(missingSubagentResults('tool error',new Set())).toBeNull()
})
