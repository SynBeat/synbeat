export interface ModelCapability {
  imageInput?:boolean
  reasoning?:boolean
  thinkingRequired?:boolean
  contextWindow?:number
  maxOutputTokens?:number
}
export type ModelCapabilities = Record<string,ModelCapability>
export const MAX_MODEL_REQUEST_BYTES=24*1024*1024
export const modelRequestByteLimit=(imageInput=false)=>imageInput?MAX_MODEL_REQUEST_BYTES:2*1024*1024
/** Per-request output budget of the official beta pool. An organization chooses a
 * value in this range; a deployment can only lower it through the environment. */
export const OFFICIAL_MODEL_MIN_OUTPUT_TOKENS=1024,OFFICIAL_MODEL_MAX_OUTPUT_TOKENS=32768,DEFAULT_OFFICIAL_MODEL_MAX_OUTPUT_TOKENS=8192
/** Marker every harness puts on a failed turn whose model output stopped at the
 * token limit. The Hub strips it and stores the explanation alone. */
export const OUTPUT_TRUNCATED_PREFIX='output_truncated: '
export const officialModelOutputTokens=(value:unknown):number|undefined=>{
  const n=Number(value)
  return Number.isSafeInteger(n)&&n>=OFFICIAL_MODEL_MIN_OUTPUT_TOKENS&&n<=OFFICIAL_MODEL_MAX_OUTPUT_TOKENS?n:undefined
}
export function officialModelOutputTokenCeiling(env:Record<string,string|undefined>=process.env):number {
  const raw=String(env.SYNBEAT_OFFICIAL_MAX_OUTPUT_TOKENS??'').trim()
  if(!raw)return OFFICIAL_MODEL_MAX_OUTPUT_TOKENS
  const limit=/^\d+$/.test(raw)?officialModelOutputTokens(Number(raw)):undefined
  if(limit===undefined)throw new Error(`SYNBEAT_OFFICIAL_MAX_OUTPUT_TOKENS must be an integer between ${OFFICIAL_MODEL_MIN_OUTPUT_TOKENS} and ${OFFICIAL_MODEL_MAX_OUTPUT_TOKENS}.`)
  return limit
}
/** Explicit model metadata is independent of the connection protocol/provider label. */
export function modelCapabilities(value:unknown):ModelCapabilities {
  try{
    const parsed=typeof value==='string'?JSON.parse(value):value
    if(!parsed||typeof parsed!=='object'||Array.isArray(parsed))return {}
    const result:Array<[string,ModelCapability]>=[]
    for(const [name,value] of Object.entries(parsed)){
      if(!name||name.length>256||!value||typeof value!=='object'||Array.isArray(value))continue
      const raw=value as Record<string,unknown>,entry:ModelCapability={}
      for(const key of ['imageInput','reasoning','thinkingRequired'] as const)if(typeof raw[key]==='boolean')entry[key]=raw[key] as boolean
      for(const key of ['contextWindow','maxOutputTokens'] as const)if(Number.isSafeInteger(raw[key])&&Number(raw[key])>0)entry[key]=Number(raw[key])
      if(Object.keys(entry).length)result.push([name,entry])
    }
    return Object.fromEntries(result)
  }catch{return {}}
}
/** Shared model facts for UI and runtimes, including providers outside the Pi catalog.
 * https://docs.bigmodel.cn/cn/guide/models/vlm/glm-5.3-flash (2026-11-01)
 * https://docs.bigmodel.cn/cn/guide/models/text/glm-5.3
 */
export function knownModelCapability(model:string):ModelCapability {
  if(/^glm-5\.3(?:-flash(?:x)?(?:-legal)?)?$/i.test(model))return {reasoning:true,thinkingRequired:true,contextWindow:1048576,maxOutputTokens:131072}
  return {}
}
