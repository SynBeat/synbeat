import { localText } from '../language'
import { useEffect, useState } from 'react'
import { api } from '../api'
import { Button } from './ui/button'
import { EmptyCard, InsetGroup } from './ui/detail-primitives'

type Run = Awaited<ReturnType<typeof api.legacyWorkRuns>>['items'][number]
type RecordRow = Awaited<ReturnType<typeof api.legacyWorkRecords>>['items'][number]
const names: Record<string, string> = { get pipeline_runs() { return localText("Workflow", "流程") }, get work_items() { return localText("Work item", "工作项") }, get tasks() { return localText("Task", "任务") }, get node_activations() { return localText("Step history", "节点记录") }, get edge_traversals() { return localText("Workflow path", "流程路径") }, get graph_commands() { return localText("Workflow activity", "流程操作记录") }, get task_transitions() { return localText("Task transitions", "任务流转") }, get task_approvals() { return localText("Approval history", "审批记录") }, get work_item_messages() { return localText("Work discussion", "工作讨论") }, get work_assistant_delegations() { return localText("Private assistant delegation", "私人助理委托") }, get room_workflow_runs() { return localText("Linked group workflow", "群流程关联") }, get team_room_work_items() { return localText("Linked group work", "群工作关联") } }

export function LegacyWorkHistory({ organization }: { organization: string }) {
  const [runs, setRuns] = useState<Run[]>([]), [run, setRun] = useState<Run>(), [records, setRecords] = useState<RecordRow[]>([]), [offset, setOffset] = useState(0), [more, setMore] = useState(false)
  const [busy, setBusy] = useState(false), [error, setError] = useState(''), [retry, setRetry] = useState(0)
  useEffect(() => {
    const controller = new AbortController(); setBusy(true); setError('')
    const request = run
      ? api.legacyWorkRecords(run.id, offset, controller.signal, organization).then(page => { if (!controller.signal.aborted) { setRecords(old => offset ? [...old.filter(r => !page.items.some(n => n.source_id === r.source_id && n.source_table === r.source_table)), ...page.items] : page.items); setMore(page.hasMore) } })
      : api.legacyWorkRuns(offset, controller.signal, organization).then(page => { if (!controller.signal.aborted) { setRuns(old => offset ? [...old.filter(r => !page.items.some(n => n.id === r.id)), ...page.items] : page.items); setMore(page.hasMore) } })
    void request.catch(e => { if (!controller.signal.aborted) { setRecords([]); setRuns([]); setMore(false); setError(e instanceof Error ? e.message : localText("Could not load data.", "读取失败。")) } }).finally(() => { if (!controller.signal.aborted) setBusy(false) })
    return () => controller.abort()
  }, [run, offset, retry, organization])

  return (
    <div className="min-h-0 space-y-3 text-sm">
      <p className="m-0 text-xs text-muted-foreground">{localText("Imported work is read-only. Recreate unfinished items.", "迁入的工作仅供查阅，未完成工作需重新创建。")}</p>
      {run ? (
        <>
          <div className="flex items-center gap-2">
            <Button variant="ghost" size="sm" onClick={() => { setRun(undefined); setOffset(0); setRecords([]) }}>{localText("Back to work", "返回工作列表")}</Button>
            <h3 className="m-0 text-sm font-semibold text-foreground">{run.name}</h3>
          </div>
          {records.length > 0 && (
            <InsetGroup>
              {records.map(record => (
                <article key={record.source_table + ':' + record.source_id} className="space-y-1.5 px-4 py-3.5">
                  <h4 className="m-0 text-sm font-medium text-foreground">{names[record.source_table] || record.source_table} · {String(record.source.title || record.source.name || record.source.station_id || record.source_id)}</h4>
                  {(record.source.status || record.source.state) && <p className="m-0 text-xs text-muted-foreground">{localText("Original status: ", "原状态：")}{String(record.source.status || record.source.state)}</p>}
                  {['description', 'body', 'message', 'comment'].map(key => record.source[key] ? <p key={key} className="m-0 whitespace-pre-wrap break-words text-sm leading-relaxed">{String(record.source[key])}</p> : null)}
                  <details className="pt-1 text-xs">
                    <summary className="cursor-pointer text-muted-foreground">{localText("Full history", "完整历史记录")}</summary>
                    <dl className="mt-2 space-y-2 rounded-lg bg-muted/35 p-3">
                      {Object.entries(record.source).map(([key, value]) => <div key={key}><dt className="text-xs text-muted-foreground">{key}</dt><dd className="m-0 whitespace-pre-wrap break-words text-foreground">{value === null ? '—' : String(value)}</dd></div>)}
                    </dl>
                  </details>
                </article>
              ))}
            </InsetGroup>
          )}
        </>
      ) : runs.length > 0 ? (
        <InsetGroup>
          {runs.map(item => (
            <button key={item.id} type="button" className="block w-full cursor-pointer px-4 py-3.5 text-left transition-colors hover:bg-[var(--row-hover)]" onClick={() => { setOffset(0); setRecords([]); setRun(item) }}>
              <strong className="block text-sm font-medium text-foreground">{item.name}</strong>
              <p className="m-0 mt-0.5 text-xs text-muted-foreground">{localText("Original status: ", "原状态：")}{item.status} · {item.created_at}</p>
            </button>
          ))}
        </InsetGroup>
      ) : null}
      {busy && <p role="status" className="text-xs text-muted-foreground">{localText("Loading…", "正在读取…")}</p>}
      {error && <p role="alert" className="text-xs text-destructive">{error}<Button variant="ghost" size="sm" onClick={() => setRetry(v => v + 1)}>{localText("Retry", "重试")}</Button></p>}
      {!busy && !error && !(run ? records : runs).length && <EmptyCard description={localText("No work history available.", "暂无可查阅的工作历史。")} />}
      {!busy && !error && more && <Button variant="outline" size="sm" onClick={() => setOffset(run ? records.length : runs.length)}>{localText("Load more", "加载更多")}</Button>}
    </div>
  )
}
