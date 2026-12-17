import { localText } from './language'
import type { PrivateTask } from '@synbeat/types'
import type { AgentProgress } from './agentProgress'

/** Polling, submission and SSE all update the same task. A delayed transport
 * must not replace newer progress; output length is not a revision (retries
 * can legitimately remove text). */
export function reconcilePrivateTask(current: PrivateTask | null, incoming: PrivateTask | null): PrivateTask | null {
  if(!current||!incoming||current.id!==incoming.id)return incoming
  if(current.revision&&incoming.revision){
    const before=current.revision.split(':').map(Number),after=incoming.revision.split(':').map(Number)
    for(let i=0;i<3;i++){
      if(after[i]<before[i])return current
      if(after[i]>before[i])return incoming
    }
  }
  // Older device runtimes do not publish revisions. Never revive a terminal
  // task from an already in-flight progress response.
  if(['completed','failed','cancelled','interrupted'].includes(current.state)
    &&['queued','running','cancelling'].includes(incoming.state))return current
  return incoming
}

export const cloudTaskPhases:Record<string,string>={get queued() { return localText("Queued", "等待执行") },get retrying() { return localText("Retrying setup", "正在重试准备") },get preparing() { return localText("Preparing to run", "正在准备执行") },get running() { return localText("Running", "正在执行") },get working() { return localText("Running tool", "正在执行工具") },get cancelling() { return localText("Stopping", "正在停止") },get 'waiting-approval'() { return localText("Waiting for tool approval", "等待工具授权") },get 'waiting-model'() { return localText("Waiting for model response", "等待模型响应") },get 'waiting-network-approval'() { return localText("Waiting for network approval", "等待联网授权") },get thinking() { return localText("Model thinking", "模型正在思考") },get responding() { return localText("Responding", "正在回复") },get 'loading-project-memory'() { return localText("Reading authorized project memory", "正在读取已授权的项目记忆") },get compacting() { return localText("Organizing chat context before continuing", "正在整理会话上下文，完成后继续") },get 'closing-environment'() { return localText("Finishing tool calls and saving records", "正在结束工具执行并保存记录") }}

/** Use the task's whole lifetime, including device/queue waits, on both sides
 * of completion. Tool timestamps measure only part of that lifetime. */
export function privateTaskTiming(task:PrivateTask):{startedAt:number;durationMs?:number} {
  const startedAt=Date.parse(task.created_at),endedAt=Date.parse(task.ended_at??'')
  const durationMs=endedAt-startedAt
  return {startedAt,...(Number.isFinite(durationMs)&&durationMs>=0?{durationMs}:{})}
}

export function privateTaskProgress(task:PrivateTask,online?:boolean):AgentProgress {
  const phase=task.state==='cancelling'?'cancelling':task.snapshot.phase
  const deviceWaiting=task.execution_target==='device'&&task.state==='queued'&&phase==='queued'
  return {phase:deviceWaiting?'device':phase==='preparing'?'preparing':phase==='thinking'?'thinking':phase==='waiting-model'||phase==='queued'?'waiting':'working',
    since:Date.parse(task.created_at),
    label:deviceWaiting?(online?localText("Waiting for device to start", "等待设备开始"):localText("Waiting for device to reconnect", "等待设备上线")):cloudTaskPhases[phase]||localText("Running", "正在执行")}
}
