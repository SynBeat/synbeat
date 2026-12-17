import { localText } from '../language'
import { useEffect, useState } from 'react'
import { api } from '../api'
import { Button } from './ui/button'
import { EmptyCard, InsetGroup } from './ui/detail-primitives'

type Memory = Awaited<ReturnType<typeof api.legacyMemories>>['items'][number]
type Page = Awaited<ReturnType<typeof api.legacyMemoryVersions>>

export function LegacyMemoryHistory({ organization }: { organization: string }) {
  const [items, setItems] = useState<Memory[]>([]), [offset, setOffset] = useState(0), [more, setMore] = useState(false)
  const [agent, setAgent] = useState<string>(), [page, setPage] = useState<Page>(), [before, setBefore] = useState<number>()
  const [busy, setBusy] = useState(false), [error, setError] = useState(''), [retry, setRetry] = useState(0)
  useEffect(() => {
    const controller = new AbortController(); setBusy(true); setError('')
    if (agent) {
      void api.legacyMemoryVersions(agent, before, controller.signal, organization).then(value => { if (!controller.signal.aborted) setPage(old => before && old ? { ...value, items: [...old.items.filter(i => !value.items.some(n => n.id === i.id)), ...value.items] } : value) })
        .catch(e => { if (!controller.signal.aborted) { setPage(undefined); setError(e instanceof Error ? e.message : localText("Could not load data.", "读取失败。")) } }).finally(() => { if (!controller.signal.aborted) setBusy(false) })
    } else {
      void api.legacyMemories(offset, controller.signal, organization).then(value => { if (!controller.signal.aborted) { setItems(old => offset ? [...old.filter(i => !value.items.some(n => n.agent_id === i.agent_id)), ...value.items] : value.items); setMore(value.hasMore) } })
        .catch(e => { if (!controller.signal.aborted) { setItems([]); setMore(false); setError(e instanceof Error ? e.message : localText("Could not load data.", "读取失败。")) } }).finally(() => { if (!controller.signal.aborted) setBusy(false) })
    }
    return () => controller.abort()
  }, [agent, before, offset, retry, organization])

  return (
    <div className="min-h-0 space-y-3 text-sm">
      <p className="m-0 text-xs text-muted-foreground">{localText("Only you can view the private memory of deleted agents.", "已删除智能体的私人记忆，仅本人可查阅。")}</p>
      {agent ? (
        <>
          <div className="flex flex-wrap items-center gap-2">
            <Button variant="ghost" size="sm" onClick={() => { setAgent(undefined); setPage(undefined); setBefore(undefined) }}>{localText("Back to memories", "返回记忆列表")}</Button>
            <span className="break-all text-xs font-medium text-foreground">{agent}</span>
          </div>
          {page && (
            <>
              <p className="m-0 text-xs text-muted-foreground">{localText("Latest version: ", "最后版本：")}{page.current.version} · {new Date(page.current.updated_at).toLocaleString()}</p>
              <InsetGroup>
                {page.items.map(item => (
                  <article key={item.id} className="space-y-1.5 px-4 py-3.5">
                    <p className="m-0 text-xs font-medium text-foreground">{localText("Version", "版本")} {item.version} · {item.created_by} · <span className="font-normal text-muted-foreground">{new Date(item.created_at).toLocaleString()}</span></p>
                    {item.change_summary && <p className="m-0 whitespace-pre-wrap break-words text-xs text-muted-foreground">{item.change_summary}</p>}
                    <pre className="m-0 mt-2 whitespace-pre-wrap break-words font-sans text-sm leading-relaxed text-foreground/90">{item.content || localText("(Empty memory)", "（空记忆）")}</pre>
                  </article>
                ))}
              </InsetGroup>
            </>
          )}
        </>
      ) : items.length > 0 ? (
        <InsetGroup>
          {items.map(item => (
            <button key={item.agent_id} type="button" className="flex w-full cursor-pointer items-center justify-between gap-3 px-4 py-3.5 text-left transition-colors hover:bg-[var(--row-hover)]" onClick={() => { setBefore(undefined); setPage(undefined); setAgent(item.agent_id) }}>
              <span className="min-w-0 break-all text-sm font-medium text-foreground">{item.agent_id}</span>
              <span className="shrink-0 text-xs text-muted-foreground">{localText("Version", "版本")} {item.version}</span>
            </button>
          ))}
        </InsetGroup>
      ) : null}
      {busy && <p role="status" className="text-xs text-muted-foreground">{localText("Loading…", "正在读取…")}</p>}
      {error && <p role="alert" className="text-xs text-destructive">{error}<Button variant="ghost" size="sm" onClick={() => setRetry(v => v + 1)}>{localText("Retry", "重试")}</Button></p>}
      {!busy && !error && !agent && !items.length && <EmptyCard description={localText("No imported memory history.", "暂无迁入的记忆历史。")} />}
      {!busy && !error && (agent ? page?.next : more) && <Button variant="outline" size="sm" onClick={() => agent ? setBefore(page!.next!) : setOffset(items.length)}>{localText("Load more", "加载更多")}</Button>}
    </div>
  )
}
