import { localText } from './language'
export interface AgentProgress { phase: 'preparing' | 'waiting' | 'device' | 'compacting' | 'thinking' | 'working'; since: number; label?:string }

/** Only native facts advance the placeholder; an accepted request is not model output. */
export function advanceAgentProgress(current: AgentProgress | undefined, event: string, data: Record<string, unknown>, now: number): AgentProgress | undefined {
  if(['run.progress','run.heartbeat'].includes(event)&&['preparing','waiting','device','compacting','thinking','working'].includes(String(data.phase)))return {phase:data.phase as AgentProgress['phase'],since:Number(data.since)||now}
  if(event==='context_compaction.started')return {phase:'compacting',since:now}
  if(event==='context_compaction.completed'||event==='context_compaction.failed')return {phase:'waiting',since:now}
  if (event === 'runtime.timing' && data.phase === 'node_wait') return current?.phase === 'waiting' ? current : {phase:'device',since:now}
  if (event === 'runtime.timing' && data.phase === 'node_ready') return current?.phase === 'waiting' ? current : {phase:'preparing',since:now}
  if (event === 'runtime.timing' && data.phase === 'model_request') return current?.phase === 'waiting' ? current : {phase:'waiting',since:now}
  if (event === 'run.started' && ['pi','dsh'].includes(String(data.source))) return current || {phase:'preparing',since:now}
  return current
}

export const agentProgressLabel = (progress?: AgentProgress) => progress?.label||(progress?.phase==='compacting'?localText("Compacting context", "正在压缩上下文"):progress?.phase==='thinking'?localText("Thinking", "正在思考"):progress?.phase==='working'?localText("Processing", "正在处理"): progress?.phase === 'device' ? localText("Waiting for a device", "等待执行设备") : progress?.phase === 'preparing' ? localText("Preparing", "正在准备") : progress?.phase === 'waiting' ? localText("Waiting for a response", "等待响应") : localText("Agent working", "智能体正在处理"))
