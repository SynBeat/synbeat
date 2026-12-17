import { localText } from '../language'
import { useEffect, useRef, useState } from 'react'
import type { NativeRuntimeTaskState, NativeRuntimeTaskView } from '@synbeat/types'
import { api } from '../api'
import { Button } from './ui/button'
import { ChatMarkdown } from './chat/ChatMarkdown'

const labels: Record<NativeRuntimeTaskState, string> = { get queued() { return localText("Queued", "等待执行") }, get running() { return localText("Running", "正在执行") }, get cancelling() { return localText("Stopping", "正在停止") }, get completed() { return localText("Completed", "已完成") }, get failed() { return localText("Run failed", "执行失败") }, get cancelled() { return localText("Stopped", "已停止") }, get unknown() { return localText("Review result", "结果待核对") } }
const ongoing = (task: NativeRuntimeTaskView) => ['queued', 'running', 'cancelling'].includes(task.task.state)
const operationDetails = (input: Record<string, unknown>) => {
  const details = { ...input }
  for (const key of ['threadId', 'turnId', 'itemId', 'availableDecisions']) delete details[key]
  if (details.item && typeof details.item === 'object' && !Array.isArray(details.item)) {
    details.item = { ...details.item }; delete (details.item as Record<string, unknown>).id
  }
  return JSON.stringify(details, null, 2)
}

/** Local presentation and controls. Never submits or replays a native task. */
export function NativeTaskActivity({ agentId, sessionId }: { agentId: string; sessionId: string }) {
  const [items, setItems] = useState<NativeRuntimeTaskView[]>([])
  const [error, setError] = useState(''), [fresh, setFresh] = useState(false), [busy, setBusy] = useState(false)
  const lifetime = useRef<AbortController | null>(null), revision = useRef(0)
  const refresh = async (signal: AbortSignal, version: number) => {
    const value = await api.localNativeTasks(agentId, sessionId, signal)
    if (!signal.aborted && version === revision.current) { setItems(value.items); setFresh(true) }
    return value.items
  }
  useEffect(() => {
    const controller = new AbortController()
    lifetime.current = controller
    let timer: ReturnType<typeof setTimeout> | undefined
    const poll = async () => {
      let delay = 5000
      const version = revision.current
      try { const items = await refresh(controller.signal, version); if (items.some(ongoing)) delay = 1000 }
      catch { if (!controller.signal.aborted && version === revision.current) setFresh(false) }
      if (!controller.signal.aborted) timer = setTimeout(() => void poll(), delay)
    }
    void poll()
    return () => { controller.abort(); clearTimeout(timer) }
  }, [agentId, sessionId])
  const act = async (operation: () => Promise<unknown>) => {
    const controller = lifetime.current
    if (!controller || controller.signal.aborted || busy || !fresh) return
    revision.current++; setBusy(true); setError(''); setFresh(false)
    try { await operation() }
    catch { if (!controller.signal.aborted) setError(localText("Could not confirm the action. Check the refreshed task status.", "操作未能确认，请查看刷新后的任务状态。")) }
    finally {
      const version = ++revision.current
      try { await refresh(controller.signal, version) }
      catch { if (!controller.signal.aborted) setFresh(false) }
      if (!controller.signal.aborted) setBusy(false)
    }
  }
  if (!items.length) return null
  return <section aria-label={localText("Local Codex task", "本机 Codex 任务")} className="space-y-4 py-3">
    {!fresh && <p role="status" className="text-xs text-muted-foreground">{localText("Reconnecting to the local task. Controls will return once its status is confirmed.", "正在重新连接本机任务，状态确认前暂不可操作。")}</p>}
    {error && <p role="alert" className="text-xs text-destructive">{error}</p>}
    {items.map(view => <article key={view.task.id} className="space-y-3 rounded-lg border border-border p-3 text-xs">
      <div className="flex items-center justify-between gap-3"><strong>Codex · {labels[view.task.state]}</strong>
        {view.controllable && <Button type="button" size="sm" variant="ghost" disabled={busy || !fresh} onClick={() => void act(() => api.cancelLocalNativeTask(agentId, sessionId, view.task.id))}>{localText("Stop this task", "停止本次任务")}</Button>}
      </div>
      {view.requestText && <div className="whitespace-pre-wrap break-words rounded bg-muted/50 p-2">{view.requestText}</div>}
      {view.content.reasoningSummary && <details><summary className="cursor-pointer text-muted-foreground">{localText("Reasoning summary", "思考摘要")}</summary><div className="mt-2 whitespace-pre-wrap break-words">{view.content.reasoningSummary}</div></details>}
      {view.content.tools.length > 0 && <details><summary className="cursor-pointer text-muted-foreground">{localText("Tool activity ·", "工具活动 ·")} {view.content.tools.length} {localText("items", "项")}</summary><div className="mt-2 space-y-2">{view.content.tools.map(tool => <details key={tool.id} className="rounded border border-border p-2">
        <summary className="cursor-pointer break-words">{tool.name} · {tool.state === 'completed' ? localText("Complete", "完成") : tool.state === 'failed' ? localText("Failed", "失败") : ongoing(view) ? localText("In progress", "进行中") : localText("Result unconfirmed", "结果未确认")}</summary>
        {tool.arguments && <pre className="mt-2 max-h-60 overflow-auto whitespace-pre-wrap break-all">{tool.arguments}</pre>}
        {tool.result && <pre className="mt-2 max-h-60 overflow-auto whitespace-pre-wrap break-all">{tool.result}</pre>}
      </details>)}</div></details>}
      {view.content.outputText && <ChatMarkdown compact>{view.content.outputText}</ChatMarkdown>}
      {view.content.error && <p className="whitespace-pre-wrap break-words text-destructive">{view.content.error}</p>}
      {view.content.truncated && <p className="text-muted-foreground">{localText("Long output or tool logs have been truncated.", "较长的输出或工具记录已截断显示。")}</p>}
      {view.task.requiresReview && <div className="space-y-2"><p role="status" className="text-amber-700">{localText("The full result is unknown. Check for file changes before continuing. The task will not rerun automatically.", "无法确认本次任务的完整结果；可能已有文件修改，请核对后再继续。任务不会自动重跑。")}</p>
        <Button type="button" size="sm" variant="secondary" disabled={busy || !fresh} onClick={() => {
          if (window.confirm(localText("Verify on the device that the native process stopped and review possible file changes. Confirmation closes this task and allows new tasks without marking this one successful. Have you completed these checks?", "请在执行设备上确认原生进程已经停止，并检查本次任务可能修改的文件。确认后将关闭此任务并允许后续任务执行，不会将其标记为成功。是否已经完成上述检查？"))) void act(() => api.reviewLocalNativeTask(agentId, sessionId, view.task.id))
        }}>{localText("Checked, close task", "已核对，关闭本次任务")}</Button></div>}
      {view.task.reviewedAt && <p className="text-muted-foreground">{localText("Reviewed and closed. The original result remains unconfirmed. The task was not rerun.", "已人工核对并关闭；原始结果仍未确认，任务未重跑。")}</p>}
      {view.approvals.map(approval => <div key={approval.id} className="space-y-2 rounded-md border border-border bg-muted/40 p-3">
        <strong>{localText("Awaiting your approval ·", "等待你的授权 ·")} {approval.toolName}</strong><p>{approval.summary}</p>
        <details open><summary className="cursor-pointer">{localText("View action", "查看本次操作")}</summary><pre className="mt-2 max-h-72 overflow-auto whitespace-pre-wrap break-all">{operationDetails(approval.toolInput)}</pre></details>
        <div className="flex gap-2"><Button type="button" size="sm" disabled={busy || !fresh || !view.controllable} onClick={() => void act(() => api.decideLocalNativeTask(agentId, sessionId, view.task.id, approval.id, approval.actionDigest, 'approved'))}>{localText("Allow once", "允许本次")}</Button>
          <Button type="button" size="sm" variant="secondary" disabled={busy || !fresh || !view.controllable} onClick={() => void act(() => api.decideLocalNativeTask(agentId, sessionId, view.task.id, approval.id, approval.actionDigest, 'rejected'))}>{localText("Reject", "拒绝")}</Button></div>
      </div>)}
    </article>)}
  </section>
}
