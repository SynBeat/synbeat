import type { NativeRuntimeTaskContent, RuntimeStreamEvent } from '@synbeat/types'

export const emptyNativeTaskContent = (): NativeRuntimeTaskContent => ({ outputText: '', reasoningSummary: '', tools: [], error: null, truncated: false })

/** Display only: events cannot establish success; the durable host journal does that. */
export function presentNativeTaskEvent(content: NativeRuntimeTaskContent, event: RuntimeStreamEvent) {
  const limited = (text: string, limit: number) => {
    if (text.length > limit) content.truncated = true
    return text.slice(0, limit)
  }
  const timeline=content.timeline??=[]
  switch (event.type) {
    case 'text_delta': case 'reasoning_delta': {
      if(!event.delta)break
      const kind=event.type==='text_delta'?'text':'thinking'
      const field=kind==='text'?'outputText':'reasoningSummary'
      const last=timeline.at(-1)
      // Bound text fragmentation without dropping results for existing tools or the final answer.
      // Tool positions have their own 64-call budget so a late call can still be accounted for.
      if(last?.kind!==kind&&timeline.length>=512){content.truncated=true;break}
      content[field]=limited(content[field]+event.delta,kind==='text'?256_000:64_000)
      const end=content[field].length
      if(last?.kind===kind)last.end=end
      else timeline.push({kind,end})
      break
    }
    case 'run.completed': {
      if(event.finalText?.trim()&&event.finalText!==content.outputText){
        content.streamText=content.outputText
        content.outputText=limited(event.finalText,256_000)
      }
      break
    }
    case 'run.failed': content.error = limited(event.message, 4000); break
    case 'tool_started': case 'tool_call': case 'tool_result': {
      let tool = content.tools.find(tool => tool.id === event.toolCallId)
      if (!tool) {
        if (content.tools.length >= 64) { content.truncated = true; return }
        tool = { id: event.toolCallId, name: limited(event.toolName, 200), state: 'running', arguments: '', result: '', startedAt: Date.now() }
        timeline.push({kind:'tool',index:content.tools.length})
        content.tools.push(tool)
      }
      if (event.type === 'tool_call') tool.arguments = limited(event.arguments, 16_000)
      if (event.type === 'tool_result') { tool.endedAt = Date.now(); tool.result = limited(event.content, 16_000); tool.state = event.isError ? 'failed' : 'completed' }
      break
    }
  }
}
