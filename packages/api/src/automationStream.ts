export class AutomationRunError extends Error {
  constructor(message: string, public status: 'failed' | 'cancelled' | 'interrupted', public runId: string | null = null, public text = '') {
    super(message)
  }
}

/** A closed HTTP 200 stream is not proof of a successful Runtime turn. */
export async function readAutomationStream(response: Response, onStarted?: (runId: string) => void, taskId?: string) {
  if (!response.body) throw new AutomationRunError('执行没有返回事件流。', 'interrupted')
  const reader = response.body.getReader(), decoder = new TextDecoder()
  let buffer = '', runId: string | null = taskId ?? null, text = ''
  let terminal: 'completed' | 'failed' | 'cancelled' | 'interrupted' | null = null
  let failure = ''
  const frame = (raw: string) => {
    const lines = raw.split('\n')
    const event = lines.find(line => line.startsWith('event:'))?.slice(6).trim()
    const payload = lines.filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart()).join('\n')
    let data: Record<string, unknown>
    try { data = JSON.parse(payload) } catch { return }
    if (!data || typeof data !== 'object') return
    if (taskId) {
      if (data.id !== taskId) return
      const snapshot = data.snapshot as { final_text?: string; output?: string } | undefined
      const output = snapshot?.final_text ?? snapshot?.output
      if (typeof output === 'string') text = output.slice(0, 100_000)
      if (event === 'run.completed' && data.state === 'completed') terminal = 'completed'
      if (event === 'run.cancelled' && data.state === 'cancelled') terminal = 'cancelled'
      if (event === 'run.failed' && data.state === 'failed') terminal = 'failed'
      if (event === 'run.failed' && data.state === 'interrupted') terminal = 'interrupted'
      if (terminal && typeof data.error === 'string') failure = data.error
      return
    }
    if (typeof data.run_id === 'string' && data.run_id && !runId) { runId = data.run_id; onStarted?.(runId) }
    if (event === 'text_delta' && typeof data.delta === 'string') text = `${text}${data.delta}`.slice(0, 100_000)
    if (event === 'run.completed') terminal = 'completed'
    if (event === 'run.failed' || event === 'error') { terminal = 'failed'; failure = String(data.message || '智能体执行失败。') }
    if (event === 'run.cancelled') { terminal = 'cancelled'; failure = '执行已停止。' }
  }
  try {
    while (true) {
      const { value, done } = await reader.read()
      buffer += done ? decoder.decode() : decoder.decode(value, { stream: true })
      // Normalize after accumulating: CRLF may straddle transport chunks.
      buffer = buffer.replace(/\r\n/g, '\n')
      let boundary: number
      while ((boundary = buffer.indexOf('\n\n')) >= 0) { frame(buffer.slice(0, boundary)); buffer = buffer.slice(boundary + 2) }
      if (done) { if (buffer.trim()) frame(buffer); break }
    }
  } catch (error) {
    throw new AutomationRunError(error instanceof Error ? error.message : '执行连接中断。', 'interrupted', runId, text)
  } finally { reader.releaseLock() }
  if (terminal !== 'completed' || !runId) throw new AutomationRunError(failure || (terminal === 'cancelled' ? '执行已停止。' : '连接已结束，但未收到可靠的执行完成状态。'), terminal ?? 'interrupted', runId, text)
  return { runId, text }
}
