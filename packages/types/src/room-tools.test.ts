import { expect, it } from 'vitest'
import { roomToolOperation } from './room-tools.js'

it('parses only tool arguments; the host supplies all room and sender identity', () => {
  const input = {to:' Reviewer ', intent:'request', content:' Check the report '}
  expect(roomToolOperation('send_to_agent',input,'call')).toEqual({toolCallId:'call',toAgentRef:'Reviewer',intent:'request',content:'Check the report'})
  for (const key of ['roomId','fromAgentId','requesterUserId','chainId']) {
    expect(()=>roomToolOperation('send_to_agent',{...input,[key]:'forged'},'call')).toThrow()
    expect(()=>roomToolOperation('manage_team',{action:'list',[key]:'forged'},'call')).toThrow()
  }
  expect(()=>roomToolOperation('send_to_agent',{...input,content:'x'.repeat(2001)},'call')).toThrow()
  expect(()=>roomToolOperation('manage_team',{action:'change_permissions'},'call')).toThrow()
})
