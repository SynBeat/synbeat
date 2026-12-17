import { localText } from '../language'
import { useEffect, useState } from 'react'
import { api } from '../api'
import { Button } from './ui/button'
import { EmptyCard, InsetGroup, PropertyRow } from './ui/detail-primitives'

type Item = Awaited<ReturnType<typeof api.legacyStates>>['items'][number]
const names: Record<string, string> = { get agent_homes() { return localText("Previous agent status", "智能体旧状态") }, get cloud_tool_settings() { return localText("Chat model selection", "会话模型选择") }, get private_followups() { return localText("Private follow-up", "私人跟进") }, get room_followups() { return localText("Group follow-up", "群跟进") }, get notifications() { return localText("Past notifications", "历史通知") } }
const fields: Record<string, string> = { get title() { return localText("Title", "标题") }, get instructions() { return localText("Original follow-up", "原跟进内容") }, get result() { return localText("Result", "结果") }, get status() { return localText("Original status", "原状态") }, get due_at() { return localText("Original schedule", "原计划时间") }, get expires_at() { return localText("Original deadline", "原到期时间") }, get lifecycle_state() { return localText("Original wake status", "原唤醒状态") }, get state_json() { return localText("Persistent state", "持久状态") }, get model() { return localText("Model", "模型") }, get provider_id() { return localText("Model provider", "模型提供商") }, get created_at() { return localText("Created", "创建时间") }, get updated_at() { return localText("Updated", "更新时间") }, get sleep_reason() { return localText("Sleep reason", "休眠原因") }, get last_wake_reason() { return localText("Wake reason", "唤醒原因") } }

export function LegacyStateHistory({ organization }: { organization: string }) {
  const [items, setItems] = useState<Item[]>([]), [selected, setSelected] = useState<Item>(), [source, setSource] = useState<Record<string, string | number | null>>(), [offset, setOffset] = useState(0), [more, setMore] = useState(false), [busy, setBusy] = useState(false), [error, setError] = useState(''), [retry, setRetry] = useState(0)
  useEffect(() => {
    const controller = new AbortController(); setBusy(true); setError('')
    const task = selected
      ? api.legacyState(selected.source_table, selected.source_id, controller.signal, organization).then(value => { if (!controller.signal.aborted) setSource(value.record.source) })
      : api.legacyStates(offset, controller.signal, organization).then(page => { if (!controller.signal.aborted) { setItems(old => offset ? [...old.filter(i => !page.items.some(n => n.source_table === i.source_table && n.source_id === i.source_id)), ...page.items] : page.items); setMore(page.hasMore) } })
    void task.catch(e => { if (!controller.signal.aborted) { setSource(undefined); setItems([]); setMore(false); setError(e instanceof Error ? e.message : localText("Could not load data.", "读取失败。")) } }).finally(() => { if (!controller.signal.aborted) setBusy(false) })
    return () => controller.abort()
  }, [selected, offset, retry, organization])

  return (
    <div className="min-h-0 space-y-3 text-sm">
      <p className="m-0 text-xs text-muted-foreground">{localText("Past states and follow-ups are read-only. Recreate work to continue it.", "旧状态和跟进仅供查阅。需要继续的工作请重新创建。")}</p>
      {selected ? (
        <>
          <div className="flex flex-wrap items-center gap-2">
            <Button variant="ghost" size="sm" onClick={() => { setSelected(undefined); setSource(undefined) }}>{localText("Back to list", "返回列表")}</Button>
            <h3 className="m-0 text-sm font-semibold text-foreground">{names[selected.source_table]} · {selected.title || selected.source_id}</h3>
          </div>
          {source && (
            <InsetGroup as="dl">
              {Object.entries(source).map(([key, value]) => (
                <PropertyRow key={key} label={fields[key] || key} multiline={String(value ?? '').length > 60} value={<span className="whitespace-pre-wrap break-words">{value === null ? '—' : String(value)}</span>} />
              ))}
            </InsetGroup>
          )}
        </>
      ) : items.length > 0 ? (
        <InsetGroup>
          {items.map(item => (
            <button key={item.source_table + ':' + item.source_id} type="button" className="block w-full cursor-pointer px-4 py-3.5 text-left transition-colors hover:bg-[var(--row-hover)]" onClick={() => { setSource(undefined); setSelected(item) }}>
              <strong className="block text-sm font-medium text-foreground">{names[item.source_table]} · {item.title || item.source_id}</strong>
              {item.status && <p className="m-0 mt-0.5 text-xs text-muted-foreground">{localText("Original status: ", "原状态：")}{item.status}</p>}
            </button>
          ))}
        </InsetGroup>
      ) : null}
      {busy && <p role="status" className="text-xs text-muted-foreground">{localText("Loading…", "正在读取…")}</p>}
      {error && <p role="alert" className="text-xs text-destructive">{error}<Button variant="ghost" size="sm" onClick={() => setRetry(v => v + 1)}>{localText("Retry", "重试")}</Button></p>}
      {!busy && !error && !selected && !items.length && <EmptyCard description={localText("No imported history.", "暂无迁入的历史记录。")} />}
      {!busy && !error && !selected && more && <Button variant="outline" size="sm" onClick={() => setOffset(items.length)}>{localText("Load more", "加载更多")}</Button>}
    </div>
  )
}
