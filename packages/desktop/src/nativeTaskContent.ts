import type { NativeRuntimeTaskContent, RuntimeStreamEvent } from '@synbeat/types'

export const emptyNativeTaskContent = (): NativeRuntimeTaskContent => ({ outputText: '', reasoningSummary: '', tools: [], error: null, truncated: false })

/** Display only: events cannot establish success; the durable host journal does that. */
export function presentNativeTaskEvent(content: NativeRuntimeTaskContent, event: RuntimeStreamEvent) {
  const limited = (text: string, limit: number) => {
    if (text.length > limit) content.truncated = true
    return text.slice(0, limit)
  }
  switch (event.type) {
    case 'text_delta': content.outputText = limited(content.outputText + event.delta, 256_000); break
    case 'reasoning_delta': content.reasoningSummary = limited(content.reasoningSummary + event.delta, 64_000); break
    case 'run.completed': if (event.finalText !== undefined) content.outputText = limited(event.finalText, 256_000); break
    case 'run.failed': content.error = limited(event.message, 4000); break
    case 'tool_started': case 'tool_call': case 'tool_result': {
      let tool = content.tools.find(tool => tool.id === event.toolCallId)
      if (!tool) {
        if (content.tools.length >= 64) { content.truncated = true; return }
        tool = { id: event.toolCallId, name: limited(event.toolName, 200), state: 'running', arguments: '', result: '' }
        content.tools.push(tool)
      }
      if (event.type === 'tool_call') tool.arguments = limited(event.arguments, 16_000)
      if (event.type === 'tool_result') { tool.result = limited(event.content, 16_000); tool.state = event.isError ? 'failed' : 'completed' }
      break
    }
  }
}
