import { localText } from './language'
export type StreamEvent = Record<string, unknown> & { run_id?: string }
export interface RunSnapshot { state: string; messages: unknown[]; failure_message?: string | null; progress?:{phase:string;since:number} }

/** Recover the accepted run by reading it; never retry the side-effecting POST. */
export async function consumeAgentStream(
  response: Response,
  onEvent: (event: string, data: StreamEvent) => void,
  signal: AbortSignal,
  snapshot?: (runId: string, signal: AbortSignal) => Promise<RunSnapshot>,
) {
  let runId = ''
  const reader = response.body?.getReader()
  if (!reader) throw new Error(localText("The server returned no event stream", "服务器没有返回事件流"))
  const cancel = () => { void reader.cancel().catch(() => undefined) }
  signal.addEventListener('abort', cancel, { once: true })
  let idle: ReturnType<typeof setTimeout> | undefined
  try {
    const decoder = new TextDecoder()
    let buffer = '', event = ''
    while (!signal.aborted) {
      idle = setTimeout(cancel, 45_000)
      const { done, value } = await reader.read()
      clearTimeout(idle)
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      const lines = buffer.split('\n')
      buffer = lines.pop() || ''
      for (const raw of lines) {
        const line = raw.replace(/\r$/, '')
        if (line.startsWith('event:')) event = line.slice(6).trim()
        else if (line.startsWith('data:') && event) {
          const data = JSON.parse(line.slice(5).trim()) as StreamEvent
          if (data.run_id) runId = data.run_id
          onEvent(event, data)
          if (['run.completed', 'run.failed', 'run.cancelled','native.end'].includes(event)) return
          event = ''
        }
      }
    }
    if (!signal.aborted) throw new Error(localText("The live connection ended early", "实时连接提前结束"))
  } catch (error) {
    if (!signal.aborted && (!snapshot || !runId)) throw error
  } finally {
    clearTimeout(idle)
    signal.removeEventListener('abort', cancel)
    await reader.cancel().catch(() => undefined)
    reader.releaseLock()
  }
  if (signal.aborted || !snapshot || !runId) return
  onEvent('stream.reconnecting', { run_id: runId })
  let delay = 1000
  while (!signal.aborted) {
    let state: RunSnapshot | undefined
    try {
      state = await snapshot(runId, signal)
      delay = 1000
    } catch (error) {
      if (signal.aborted) return
      if (error && typeof error === 'object' && 'status' in error && [401, 403, 404].includes(Number(error.status))) throw error
      delay = Math.min(delay * 2, 10_000)
    }
    if (signal.aborted) return
    if (state) {
      onEvent('run.snapshot', { run_id: runId, ...state })
      if (['completed', 'failed', 'cancelled'].includes(state.state)) {
        onEvent(`run.${state.state}`, { run_id: runId, message: state.failure_message })
        return
      }
    }
    await new Promise<void>(resolve => {
      const finish = () => { clearTimeout(timer); signal.removeEventListener('abort', finish); resolve() }
      const timer = setTimeout(finish, delay)
      signal.addEventListener('abort', finish, { once: true })
      if (signal.aborted) finish()
    })
  }
}
