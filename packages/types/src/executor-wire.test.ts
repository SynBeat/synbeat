import { describe, expect, it } from 'vitest'
import { compactExecutorEvent } from './executor-wire.js'
import type { ExecutorEvent } from './index.js'

describe('executor delta transport',()=>{
 it('keeps each new delta without repeatedly transmitting or mutating its full prefix',()=>{
  const event:ExecutorEvent={type:'agent_event',event:{type:'reasoning_delta',runId:'run',source:'pi',delta:'new',partial:'previous new'}}
  expect(compactExecutorEvent(event)).toEqual({type:'agent_event',event:{type:'reasoning_delta',runId:'run',source:'pi',delta:'new'}})
  expect(event.event).toHaveProperty('partial','previous new')
 })
 it('preserves tool arguments and final answer evidence verbatim',()=>{
  for(const event of [
   {type:'agent_event',event:{type:'tool_call',runId:'run',source:'pi',toolCallId:'tool',toolName:'write',arguments:'{"partial":"file content"}'}},
   {type:'agent_event',event:{type:'run.completed',runId:'run',source:'pi',finalText:'answer'}},
  ] as ExecutorEvent[])expect(compactExecutorEvent(event)).toBe(event)
 })
})
