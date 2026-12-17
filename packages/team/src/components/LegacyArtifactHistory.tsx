import { localText } from '../language'
import { useEffect, useState } from 'react'
import { api } from '../api'
import { Button } from './ui/button'
import { EmptyCard, InsetGroup } from './ui/detail-primitives'

type Artifact = Awaited<ReturnType<typeof api.legacyArtifacts>>['items'][number]

export function LegacyArtifactHistory({ organization }: { organization: string }) {
  const [items, setItems] = useState<Artifact[]>([]), [offset, setOffset] = useState(0), [more, setMore] = useState(false), [busy, setBusy] = useState(false), [error, setError] = useState(''), [retry, setRetry] = useState(0), [downloading, setDownloading] = useState<string>()
  useEffect(() => {
    const controller = new AbortController(); setBusy(true); setError('')
    void api.legacyArtifacts(offset, controller.signal, organization).then(page => { if (!controller.signal.aborted) { setItems(old => offset ? [...old.filter(i => !page.items.some(n => n.id === i.id)), ...page.items] : page.items); setMore(page.hasMore) } })
      .catch(e => { if (!controller.signal.aborted) { setItems([]); setMore(false); setError(e instanceof Error ? e.message : localText("Could not load data.", "读取失败。")) } }).finally(() => { if (!controller.signal.aborted) setBusy(false) })
    return () => controller.abort()
  }, [offset, retry, organization])
  const download = async (item: Artifact) => {
    setDownloading(item.id); setError('')
    try { const blob = await api.legacyArtifactDownload(item.id, undefined, organization), url = URL.createObjectURL(blob), link = document.createElement('a'); link.href = url; link.download = item.name; link.click(); setTimeout(() => URL.revokeObjectURL(url), 1000) }
    catch (e) { setError(e instanceof Error ? e.message : localText("Download failed.", "下载失败。")) } finally { setDownloading(undefined) }
  }
  return (
    <div className="min-h-0 space-y-3 text-sm">
      <p className="m-0 text-xs text-muted-foreground">{localText("Verified historical deliverables and uploads.", "已核验内容的历史成果和上传文件。")}</p>
      {items.length > 0 && (
        <InsetGroup>
          {items.map(item => (
            <div key={item.id} className="flex items-center justify-between gap-3 px-4 py-3.5">
              <div className="min-w-0 flex-1 break-all">
                <strong className="block text-sm font-medium text-foreground">{item.name}</strong>
                <p className="m-0 mt-0.5 text-xs tabular-nums text-muted-foreground">{item.size.toLocaleString()} {localText("bytes", "字节")}</p>
              </div>
              <Button variant="outline" size="sm" disabled={!!downloading} onClick={() => void download(item)}>{downloading === item.id ? localText("Downloading…", "下载中…") : localText("Download", "下载")}</Button>
            </div>
          ))}
        </InsetGroup>
      )}
      {busy && <p role="status" className="text-xs text-muted-foreground">{localText("Loading…", "正在读取…")}</p>}
      {error && <p role="alert" className="text-xs text-destructive">{error}<Button variant="ghost" size="sm" onClick={() => setRetry(v => v + 1)}>{localText("Retry", "重试")}</Button></p>}
      {!busy && !error && !items.length && <EmptyCard description={localText("No imported files.", "暂无迁入的历史文件。")} />}
      {!busy && !error && more && <Button variant="outline" size="sm" onClick={() => setOffset(items.length)}>{localText("Load more", "加载更多")}</Button>}
    </div>
  )
}
