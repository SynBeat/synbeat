import {describe,expect,it} from 'vitest'
import {modelRequestDiagnostics,ModelUsageObserver} from './modelUsageObservation.js'

describe('model completion diagnostics',()=>{
  it('retains length across a split stream and a separate usage trailer without double counting',()=>{
    const observer=new ModelUsageObserver(true,'chat')
    const stream=[
      {choices:[{delta:{content:'部分正文'}}]},
      {choices:[{finish_reason:'length'}]},
      {choices:[],usage:{completion_tokens:8192,completion_tokens_details:{reasoning_tokens:7000}}},
    ].map(value=>'data: '+JSON.stringify(value)+'\r\n\r\n').join('')+'data: [DONE]\n\n'
    for(const byte of new TextEncoder().encode(stream)) observer.feed(Uint8Array.of(byte))
    observer.feed(undefined,true)
    expect(modelRequestDiagnostics({max_completion_tokens:8192,reasoning_effort:'low',thinking:{type:'enabled'}},observer.accumulator))
      .toEqual({thinkingType:'enabled',requestedMaxTokens:8192,reasoningEffort:'low',stopReason:'length',outputTokens:8192,reasoningTokens:7000})
    expect(observer.accumulator.counts.outputTokens).toBe(8192)
  })
  it('distinguishes incomplete responses from successful ones',()=>{
    const observer=new ModelUsageObserver(false,'responses')
    observer.feed(Buffer.from(JSON.stringify({status:'incomplete',incomplete_details:{reason:'max_output_tokens'},
      usage:{output_tokens:42,output_tokens_details:{reasoning_tokens:0}}})),true)
    expect(modelRequestDiagnostics({max_output_tokens:42,reasoning:{effort:'high'}},observer.accumulator))
      .toEqual({thinkingType:null,requestedMaxTokens:42,reasoningEffort:'high',stopReason:'max_output_tokens',outputTokens:42,reasoningTokens:0})
    const stream=new ModelUsageObserver(true,'responses')
    stream.feed(Buffer.from('data: {"response":{"status":"completed"}}\n\n'),true)
    expect(stream.accumulator.stopReason).toBe('completed')
  })
  it('recognizes messages stop reasons even without usage',()=>{
    const observer=new ModelUsageObserver(true,'messages')
    observer.feed(Buffer.from('data: {"delta":{"stop_reason":"end_turn"}}\n\n'),true)
    expect(observer.accumulator.stopReason).toBe('end_turn')
  })
  it('never passes through arbitrary strings, unknown counts or response content',()=>{
    const observer=new ModelUsageObserver(false,'chat')
    observer.feed(Buffer.from('{"choices":[{"finish_reason":"secret"}],"usage":{"completion_tokens":-1,"completion_tokens_details":{"reasoning_tokens":"secret"}}}'),true)
    expect(modelRequestDiagnostics({messages:['secret'],reasoning_effort:'secret',max_tokens:'secret'},observer.accumulator))
      .toEqual({thinkingType:null,requestedMaxTokens:null,reasoningEffort:null,stopReason:null,outputTokens:null,reasoningTokens:null})
  })
})
