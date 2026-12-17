export interface RuntimeStartupProgress { phase: 'preparing' | 'waiting' | 'active' | 'device'; since: string }

/** Run acceptance, provider dispatch, and real output are separate facts. */
export function runtimeStartupProgress(current: RuntimeStartupProgress | undefined, event: string, data: Record<string, unknown>, now: string): RuntimeStartupProgress | undefined {
  if (current?.phase === 'active') return current
  if (event === 'runtime.timing' && data.phase === 'node_wait') return current?.phase === 'waiting' ? current : { phase: 'device', since: now }
  if (event === 'runtime.timing' && data.phase === 'node_ready') return current?.phase === 'waiting' ? current : { phase: 'preparing', since: now }
  if (event === 'text_delta' || event === 'reasoning_delta' || event === 'tool_call') return { phase: 'active', since: now }
  if (event === 'runtime.timing' && data.phase === 'model_request') return current?.phase === 'waiting' ? current : { phase: 'waiting', since: now }
  if (event === 'run.started' && ['pi','dsh'].includes(String(data.source))) return current || { phase: 'preparing', since: now }
  return current
}
