/** Shared wire routing. A provider is configured once; engines consume the same selection. */
export const MODEL_PROVIDER_KINDS = ['openai','anthropic','deepseek','dashscope','ollama','vllm','custom'] as const
export function modelFamily(harness:string,provider:string):'messages'|'chat' {
  return provider==='anthropic'||harness==='dsh'&&provider==='deepseek'?'messages':'chat'
}
export function localModelBase(harness:string,provider:string):string {
  return modelFamily(harness,provider)==='messages'?'https://model.synbeat.invalid':'https://model.synbeat.invalid/v1'
}
