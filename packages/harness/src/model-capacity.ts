import {OUTPUT_TRUNCATED_PREFIX,knownModelCapability,type ModelCapability,type AgentConfig} from '@synbeat/types'
import {getBuiltinModels,getBuiltinProviders} from '@earendil-works/pi-ai/providers/all'

/** Per-request output ceiling the Hub gateway enforces on this binding. Only the
 * official beta pool sets it; it wins over the declared capacity and turn overrides. */
export function outputTokenCap(agent:Pick<AgentConfig,'harnessConfig'>):number|undefined {
  const cap=Number(agent.harnessConfig.outputTokenCap)
  return Number.isSafeInteger(cap)&&cap>0?cap:undefined
}

/** Match configured/native model capacity rather than imposing an engine-specific ceiling. */
export function modelCapacity(agent:AgentConfig,catalogOverride?:{contextWindow:number;maxTokens:number}){
  const catalog=getBuiltinProviders().flatMap(provider=>getBuiltinModels(provider)).filter(model=>model.id===agent.llmModel)
  const native=catalogOverride||catalog.find(model=>model.provider===agent.llmProvider)||catalog[0]
  const metadata:ModelCapability={...knownModelCapability(agent.llmModel||''),...(agent.harnessConfig.modelMetadata as ModelCapability||{})}
  const positive=(value:unknown)=>Number.isSafeInteger(Number(value))&&Number(value)>0?Number(value):undefined
  const cap=outputTokenCap(agent),maxOutputTokens=positive(metadata.maxOutputTokens)||native?.maxTokens||16384
  return {contextWindow:positive(agent.harnessConfig.contextWindow)||positive(metadata.contextWindow)||native?.contextWindow||128000,
    maxOutputTokens:cap?Math.min(maxOutputTokens,cap):maxOutputTokens}
}

/** A length stop leaves the reply incomplete, so the turn fails. Name the budget
 * that was actually hit: only an administrator can raise the beta pool's, while
 * a personal provider's budget is the requester's own model or turn setting. */
export function outputTruncatedMessage(cap:number|undefined):string {
  return OUTPUT_TRUNCATED_PREFIX+(cap
    ? `模型输出达到内测模型单次输出上限（${cap} tokens），结果不完整。该上限由组织管理员设置，请缩小单次任务范围后继续。`
    : '模型输出达到 token 上限，结果不完整。请提高输出预算后重试。')
}
