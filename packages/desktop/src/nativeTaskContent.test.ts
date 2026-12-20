import { expect, it } from 'vitest'
import { emptyNativeTaskContent, presentNativeTaskEvent } from './nativeTaskContent.js'

for(const source of ['codex','claude-code'] as const){
  it.each(['','   ','done','before\ndone'])('preserves interleaved '+source+' events with final %j',finalText=>{
    const content=emptyNativeTaskContent(),base={source,runId:'run'}
    const tool={...base,toolCallId:'id',toolName:'read'}
    presentNativeTaskEvent(content,{...base,type:'text_delta',delta:'before'})
    presentNativeTaskEvent(content,{...tool,type:'tool_started'})
    presentNativeTaskEvent(content,{...tool,type:'tool_call',arguments:'{}'})
    presentNativeTaskEvent(content,{...base,type:'reasoning_delta',delta:'thinking'})
    presentNativeTaskEvent(content,{...tool,type:'tool_result',isError:true,content:'File not found'})
    presentNativeTaskEvent(content,{...base,type:'text_delta',delta:'do'})
    presentNativeTaskEvent(content,{...base,type:'text_delta',delta:'ne'})
    presentNativeTaskEvent(content,{...base,type:'run.completed',finalText})
    expect(content.streamText??content.outputText).toBe('beforedone')
    expect(content.timeline).toEqual([{kind:'text',end:6},{kind:'tool',index:0},{kind:'thinking',end:8},{kind:'text',end:10}])
    expect(content.tools).toMatchObject([{state:'failed',result:'File not found'}])
    expect(content.outputText).toBe(finalText.trim()?finalText:'beforedone')
  })
}

it('bounds fragmented streams while retaining late tool outcomes and the final answer',()=>{
  const content=emptyNativeTaskContent(),base={source:'codex' as const,runId:'run'}
  const tool={...base,toolCallId:'id',toolName:'read'}
  presentNativeTaskEvent(content,{...tool,type:'tool_started'})
  for(let i=0;i<256;i++){
    presentNativeTaskEvent(content,{...base,type:'text_delta',delta:'a'})
    presentNativeTaskEvent(content,{...base,type:'reasoning_delta',delta:'b'})
  }
  expect(content.timeline).toHaveLength(512)
  expect(content.truncated).toBe(true)
  presentNativeTaskEvent(content,{...tool,type:'tool_result',content:'done',isError:false})
  presentNativeTaskEvent(content,{...base,type:'run.completed',finalText:'final answer'})
  expect(content.tools[0]).toMatchObject({state:'completed',result:'done'})
  expect(content.outputText).toBe('final answer')
  expect(content.streamText).toBe('a'.repeat(256))
})
