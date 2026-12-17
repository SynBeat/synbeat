import { expect, it } from 'vitest'
import { followupOperation } from './followup-tool.js'
it('rejects model-supplied identities, malformed actions and ambiguous notifications', () => {
  for (const value of [null, [], {action:'list',agent_id:'other'}, {action:'create'}, {action:'update',id:'f'}, {action:'complete',outcome:'attention',summary:'pending',notify:false}, {action:'complete',outcome:'completed',summary:'done',notify:true}]) expect(()=>followupOperation(value)).toThrow()
  expect(followupOperation({action:'complete',outcome:'completed',summary:'done',notify:false})).toMatchObject({action:'complete'})
})
