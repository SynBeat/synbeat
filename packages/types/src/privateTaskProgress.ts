import type { PrivateTaskEvent, PrivateTaskSnapshot } from './privateExecutionControl.js'

/** Shared ordered live transcript for device and cloud loops. Bounded separately
 * from the durable transcript so a long run cannot grow every progress poll. */
export function recordPrivateTaskEvent(snapshot: PrivateTaskSnapshot, type: string, data: Record<string, any>, now = Date.now()) {
  const events = snapshot.events ??= []
  const text = (value: unknown) => String(value ?? '').slice(0, 64000)
  if(type==='run.completed'&&typeof data.finalText==='string')snapshot.final_text=data.finalText.slice(-32768)
  if (type === 'text_delta' || type === 'reasoning_delta') {
    const kind = type === 'text_delta' ? 'text' : 'thinking', delta = text(data.delta), last = events.at(-1)
    if (last?.kind === kind) last.text = (last.text + delta).slice(-64000)
    else events.push({ kind, text: delta })
  } else if (type === 'subagent_started') {
    const child = events.find(event => event.kind === 'tool' && event.id === data.subagentId)
    const input = JSON.stringify({ label: text(data.label), task: text(data.task) })
    if (child?.kind === 'tool') { if (child.state === 'running') child.input = input }
    else events.push({ kind: 'tool', id: text(data.subagentId), name: 'subagent', input, state: 'running', startedAt: now })
  } else if (type === 'subagent_event') {
    const child = events.find(event => event.kind === 'tool' && event.id === data.subagentId)
    if (child?.kind === 'tool' && child.state === 'running' && data.event?.type === 'text_delta') {
      child.result = typeof data.event.partial === 'string' ? data.event.partial.slice(-64000) : ((child.result || '') + text(data.event.delta)).slice(-64000)
    }
  } else if (['run.cancelled', 'run.failed', 'run.completed'].includes(type)) {
    for (const child of events) if (child.kind === 'tool' && child.state === 'running') {
      child.state = 'failed'; child.endedAt = now
      const ending=type==='run.cancelled'?'用户已中断，本工具未完成。':child.name==='subagent'?'父任务已结束，未收到子任务完成确认。':'运行已结束，但没有收到工具结果。'
      child.result = (child.result ? child.result.slice(0,64000-ending.length-1)+'\n' : '')+ending
    }
  } else if (type === 'subagent_completed' || type === 'subagent_status') {
    const child = events.find(event => event.kind === 'tool' && event.id === data.subagentId)
    if(child?.kind==='tool' && child.state==='running' && data.status==='running' && typeof data.summary==='string')child.result=text(data.summary)
    if (child?.kind === 'tool' && (type === 'subagent_completed' || ['failed', 'cancelled'].includes(data.status))) {
      child.state = type === 'subagent_completed' ? 'completed' : 'failed'
      child.result = text(data.output ?? data.summary)
      child.endedAt = now
    }
  } else if (type === 'tool_call') {
    events.push({ kind: 'tool', id: text(data.toolCallId), name: text(data.toolName), input: text(data.arguments), state: 'running', startedAt: now })
  } else if (type === 'tool_result') {
    const tool = [...events].reverse().find(event => event.kind === 'tool' && event.id === data.toolCallId)
    const result = { result: text(data.content), state: data.isError ? 'failed' as const : 'completed' as const, endedAt: now }
    if (tool?.kind === 'tool') Object.assign(tool, result)
    else events.push({ kind: 'tool', id: text(data.toolCallId), name: text(data.toolName), input: '', ...result })
  } else if (type === 'message.accepted' || type === 'message.queued') {
    const pending=events.find(event=>event.kind==='steering'&&event.id===data.request_id&&event.delivery==='pending')
    if(type==='message.accepted'&&pending?.kind==='steering')pending.delivery='delivered'
    else events.push({kind:'steering',text:text(data.message),id:data.request_id,delivery:type==='message.queued'?'pending':'delivered'})
  } else if (type === 'model_retry' && data.state === 'retrying') {
    for (const [kind, count] of [['text', data.discardTextChars], ['thinking', data.discardReasoningChars]] as const) {
      let remaining = Math.max(0, Number(count) || 0)
      for (let i = events.length - 1; i >= 0 && remaining > 0; i--) {
        const event = events[i]
        if (event.kind !== kind) continue
        const removed = Math.min(remaining, event.text.length)
        event.text = event.text.slice(0, event.text.length - removed); remaining -= removed
        if (!event.text) events.splice(i, 1)
      }
    }
  }
  while (events.length > 200 || JSON.stringify(events).length > 262144) events.shift()
}

/** Validate device-supplied progress without dropping tool evidence. */
export function privateTaskEvents(value: unknown): PrivateTaskEvent[] | undefined {
  if (value === undefined) return undefined
  if (!Array.isArray(value) || value.length > 200 || JSON.stringify(value).length > 262144) throw new Error('Invalid task events.')
  return value.map(event => {
    if (!event || typeof event !== 'object') throw new Error('Invalid task event.')
    if (['text', 'thinking', 'steering'].includes(event.kind) && typeof event.text === 'string' && event.text.length <= 64000) return { kind: event.kind, text: event.text, ...(event.kind==='steering'?{id:typeof event.id==='string'?event.id.slice(0,256):undefined,delivery:event.delivery==='pending'?'pending':'delivered'}:{}) }
    if (event.kind !== 'tool' || !['running', 'completed', 'failed'].includes(event.state)
      || !['id', 'name', 'input'].every(key => typeof event[key] === 'string' && event[key].length <= 64000)
      || event.result !== undefined && (typeof event.result !== 'string' || event.result.length > 64000)
      || ['startedAt', 'endedAt'].some(key => event[key] !== undefined && !Number.isFinite(event[key]))) throw new Error('Invalid task tool event.')
    return { kind: 'tool', id: event.id, name: event.name, input: event.input, state: event.state, result: event.result, startedAt: event.startedAt, endedAt: event.endedAt }
  })
}
