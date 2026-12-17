export type ModelUsageCounts={inputTokens:number|null;outputTokens:number|null;cacheReadTokens:number|null;cacheWriteTokens:number|null}
const count=(v:unknown)=>typeof v==='number'&&Number.isSafeInteger(v)&&v>=0?v:null
const object=(v:unknown):Record<string,any>=>v&&typeof v==='object'&&!Array.isArray(v)?v as Record<string,any>:{}

/** Input includes cache reads/writes; cache figures are breakdowns, never extra totals. */
export function normalizeModelUsage(raw:unknown,family='chat'):Partial<ModelUsageCounts> {
  const u=object(raw),result:Partial<ModelUsageCounts>={}
  if('prompt_tokens' in u||'completion_tokens' in u) {
    result.inputTokens=count(u.prompt_tokens);result.outputTokens=count(u.completion_tokens)
    result.cacheReadTokens=count(object(u.prompt_tokens_details).cached_tokens??u.prompt_cache_hit_tokens)
  } else if('input_tokens' in u||'output_tokens' in u||'cache_read_input_tokens' in u||'cache_creation_input_tokens' in u) {
    const input=count(u.input_tokens),read=count(u.cache_read_input_tokens),write=count(u.cache_creation_input_tokens)
    const messages=family==='messages'||'cache_read_input_tokens' in u||'cache_creation_input_tokens' in u
    result.inputTokens=input===null?null:count(input+(messages?(read??0)+(write??0):0))
    result.outputTokens=count(u.output_tokens);result.cacheReadTokens=messages?read:count(object(u.input_tokens_details).cached_tokens);result.cacheWriteTokens=write
  }
  return result
}
const stopReasons=new Set(['stop','length','tool_calls','function_call','content_filter','end_turn','max_tokens','tool_use','stop_sequence','pause_turn','refusal','completed','failed','incomplete','max_output_tokens','cancelled','model_context_window_exceeded'])
const efforts=new Set(['none','minimal','low','medium','high','xhigh','max'])

/** Only fixed labels and counts may enter diagnostics. Never copy request or response objects. */
export function modelRequestDiagnostics(body:Record<string,unknown>,usage?:ModelUsageAccumulator) {
  const thinking=object(body.thinking).type
  const effort=body.reasoning_effort??object(body.reasoning).effort
  return {
    thinkingType:thinking==='enabled'||thinking==='disabled'||thinking==='adaptive'?thinking:null,
    requestedMaxTokens:count(body.max_completion_tokens??body.max_output_tokens??body.max_tokens),
    reasoningEffort:typeof effort==='string'&&efforts.has(effort)?effort:null,
    stopReason:usage?.stopReason??null,outputTokens:usage?.counts.outputTokens??null,
    reasoningTokens:usage?.reasoningTokens??null,
  }
}
export class ModelUsageAccumulator {
  stopReason:string|null=null
  reasoningTokens:number|null=null
  counts:ModelUsageCounts={inputTokens:null,outputTokens:null,cacheReadTokens:null,cacheWriteTokens:null}
  model?:string
  private input:Record<string,unknown>={}
  accept(value:unknown,family:string) {
    const data=object(value),message=object(data.message),response=object(data.response),raw=object(data.usage??message.usage??response.usage)
    if(typeof(data.model??message.model??response.model)==='string') this.model=String(data.model??message.model??response.model).slice(0,256)
    // The terminal event and the usage trailer can arrive in separate frames.
    const result=data.response??data
    const reason=family==='responses'?object(result.incomplete_details).reason??result.status
      :family==='messages'?object(data.delta).stop_reason??data.stop_reason??message.stop_reason
      :data.choices?.[0]?.finish_reason
    if(typeof reason==='string'&&stopReasons.has(reason)) this.stopReason=reason
    if(!Object.keys(raw).length) return
    // Reasoning is a breakdown of output and must never increase billing totals.
    this.reasoningTokens=count(object(raw.completion_tokens_details??raw.output_tokens_details).reasoning_tokens)??this.reasoningTokens
    // Retain only known usage fields. A long stream cannot grow this object with
    // arbitrary provider metadata even when each individual SSE frame is small.
    for(const key of ['prompt_tokens','completion_tokens','prompt_cache_hit_tokens','input_tokens','output_tokens','cache_read_input_tokens','cache_creation_input_tokens']) {
      if(Object.hasOwn(raw,key)) this.input[key]=count(raw[key])
    }
    for(const key of ['prompt_tokens_details','input_tokens_details']) {
      if(Object.hasOwn(raw,key)) this.input[key]={cached_tokens:count(object(raw[key]).cached_tokens)}
    }
    const normalized=normalizeModelUsage(this.input,family)
    for(const key of Object.keys(normalized) as (keyof ModelUsageCounts)[]) if(normalized[key]!=null) this.counts[key]=normalized[key]!
  }
}
/** Bounded observation only; caller forwards the original bytes with normal backpressure. */
export class ModelUsageObserver {
  readonly accumulator=new ModelUsageAccumulator()
  private readonly decoder=new TextDecoder()
  private buffer=''
  private oversized=false
  private frame=''
  private frameOversized=false
  constructor(private readonly sse:boolean,private readonly family:string) {}
  private parse(line:string) {try {this.accumulator.accept(JSON.parse(line),this.family)} catch { /* Missing/malformed usage stays unknown. */ }}
  private dispatch() {if(!this.frameOversized&&this.frame) this.parse(this.frame);this.frame='';this.frameOversized=false}
  private line() {
    const value=this.buffer.replace(/[\r\n]+$/,'')
    if(this.oversized) this.frameOversized=true
    else if(!value) this.dispatch()
    else if(value.startsWith('data:')) {
      const data=value.slice(5).replace(/^ /,'')
      if(!this.frameOversized&&this.frame.length+data.length<128*1024) this.frame+=(this.frame?'\n':'')+data
      else {this.frame='';this.frameOversized=true}
    }
    this.buffer='';this.oversized=false
  }
  feed(chunk?:Uint8Array,done=false) {
    const text=chunk?this.decoder.decode(chunk,{stream:true}):this.decoder.decode()
    if(!this.sse) {
      if(this.buffer.length+text.length<=2*1024*1024&&!this.oversized) this.buffer+=text
      else {this.buffer='';this.oversized=true}
      if(done&&!this.oversized) this.parse(this.buffer);return
    }
    for(const part of text.split(/(?<=\n)/)) {
      if(!this.oversized&&this.buffer.length+part.length<=128*1024) this.buffer+=part
      else {this.buffer='';this.oversized=true}
      if(part.endsWith('\n')) this.line()
    }
    if(done) {if(this.buffer||this.oversized) this.line();this.dispatch()}
  }
}
