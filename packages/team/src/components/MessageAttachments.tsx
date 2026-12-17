import { localText, currentLanguage } from '../language'
import { useMessages } from '../messages.i18n'
import { useEffect, useRef, useState } from 'react'
import { Download, FileText, LoaderCircle } from 'lucide-react'
import { api, downloadWorkspaceFile, downloadDirectAttachment } from '../api'
import { filePreviewKind, type FilePreviewKind } from '../fileBrowserState'
import { Button } from './ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from './ui/dialog'

type Attachment = { name: string; path: string; size: number; type: string; workspace_id?: string }
type Preview = { item: Attachment; kind: FilePreviewKind; loading: boolean; loaded: number; total?: number; url?: string; text?: string; error?: string }

export function fileTransferProgress(loaded: number, total?: number) {
  const size = (bytes: number) => bytes >= 1024 * 1024 ? `${(bytes / 1024 / 1024).toFixed(1)} MB` : `${Math.ceil(bytes / 1024)} KB`
  return total ? `${size(loaded)} / ${size(total)}` : loaded ? (currentLanguage() === 'en' ? `Received ${size(loaded)}` : `已接收 ${size(loaded)}`) : localText("Connecting…", "正在连接…")
}

export function MessageAttachments({ workspaceId, sessionId, items }: { workspaceId: string; sessionId?: string | null; items: Attachment[] }) {
  const tr = useMessages()
  const [preview, setPreview] = useState<Preview | null>(null)
  const pending = useRef<{ key: string; controller: AbortController } | null>(null)
  useEffect(() => () => pending.current?.controller.abort(), [])
  useEffect(() => () => { if (preview?.url) URL.revokeObjectURL(preview.url) }, [preview?.url])
  const close = () => { pending.current?.controller.abort(); pending.current = null; setPreview(null) }
  const open = async (item: Attachment, download = false) => {
    const key = JSON.stringify([item.workspace_id || workspaceId, sessionId, item.path])
    if (pending.current?.key === key) return
    pending.current?.controller.abort()
    const controller = new AbortController(); pending.current = { key, controller }
    let kind = download ? 'download' as const : filePreviewKind(item.name, item.size)
    if (!download && item.type.startsWith('image/') && !/heic|heif/i.test(item.type)) kind = 'image'
    if (!download && item.type.startsWith('text/') && item.size <= 256 * 1024) kind = 'text'
    setPreview({ item, kind, loading: true, loaded: 0 })
    const update = (patch: Partial<Preview>) => { if (!controller.signal.aborted) setPreview(current => current ? { ...current, ...patch } : current) }
    try {
      const direct=(item.workspace_id||workspaceId)==='direct-attachment'
      if ((kind === 'text' || kind === 'markdown')&&!direct) {
        const result = await api.readWorkspaceFile(item.workspace_id || workspaceId, item.path, sessionId, controller.signal)
        update({ text: result.content, loading: false })
      } else {
        const options={
          signal: controller.signal, onProgress: (loaded, total) => update({ loaded, total }),
        } satisfies import('../api').FileDownloadOptions
        const blob = direct?await downloadDirectAttachment(item.path,options):await downloadWorkspaceFile(item.workspace_id || workspaceId, item.path, sessionId, options)
        if (controller.signal.aborted) return
        if(kind==='text'||kind==='markdown')update({text:await blob.text(),loading:false})
        else if (kind === 'download') {
          const url = URL.createObjectURL(blob), link = document.createElement('a')
          link.href = url; link.download = item.name; link.click(); setTimeout(() => URL.revokeObjectURL(url), 1000)
          update({ loading: false })
        } else {
          const media = kind === 'pdf' ? new Blob([blob], { type: 'application/pdf' }) : blob
          update({ url: URL.createObjectURL(media), loading: false })
        }
      }
    } catch (error) { if (!controller.signal.aborted) update({ loading: false, error: error instanceof Error ? error.message : tr('workspaceCouldNotReadTheAttachmentTryAgain') }) }
    finally { if (pending.current?.controller === controller) pending.current = null }
  }
  return <>
    <div className="mt-1.5 flex max-w-[520px] flex-wrap gap-1.5">{items.map(item => <button type="button" key={item.path} className="flex max-w-[240px] cursor-pointer items-center gap-2 rounded-lg border border-border bg-card px-2.5 py-2 text-left shadow-sm hover:border-primary/30" onClick={() => void open(item)}><FileText className="size-3.5 shrink-0 text-primary" /><span className="min-w-0"><b className="block truncate text-[11px] font-[570]">{item.name}</b><small className="text-[9px] text-muted-foreground">{Math.max(1, Math.round(item.size / 1024))} KB</small></span></button>)}</div>
    {preview && <Dialog open onOpenChange={value => { if (!value) close() }}><DialogContent className="max-h-[85vh] max-w-[760px] overflow-auto" data-testid="attachment-preview">
      <DialogHeader><DialogTitle className="break-all pr-6">{preview.item.name}</DialogTitle><DialogDescription>{preview.kind === 'download' ? tr('workspaceDownloadAttachment') : tr('workspacePreviewAttachment')}</DialogDescription></DialogHeader>
      {preview.loading ? <div role="status" className="flex items-center gap-2 py-8 text-sm text-muted-foreground"><LoaderCircle className="size-4 animate-spin" /><span>{preview.kind === 'download' ? tr('workspaceDownloadingAttachment') : tr('workspaceReadingAttachment')}<small className="mt-1 block">{fileTransferProgress(preview.loaded, preview.total)}</small></span></div>
        : preview.error ? <p role="alert" className="py-4 text-sm text-destructive">{preview.error}</p>
        : preview.kind === 'download' ? <p role="status" className="py-4 text-sm text-muted-foreground">{tr('workspaceCheckYourBrowserSDownloadsListFor')}</p>
        : preview.url ? preview.kind === 'pdf' ? <iframe title={preview.item.name} src={preview.url} className="h-[60vh] w-full" /> : <img src={preview.url} alt={preview.item.name} className="max-h-[65vh] max-w-full self-center object-contain" onError={() => setPreview(current => current ? { ...current, error: tr('workspaceImagePreviewUnavailableDownloadTheImageTo') } : current)} />
        : <pre className="max-h-[65vh] overflow-auto whitespace-pre-wrap rounded-lg bg-secondary p-3 text-xs leading-relaxed">{preview.text}</pre>}
      <DialogFooter>{preview.error && <Button variant="secondary" onClick={() => void open(preview.item)}>{tr('uiRetry')}</Button>}{!preview.loading && preview.kind !== 'download' && <Button variant="secondary" onClick={() => void open(preview.item, true)}><Download />{tr('workspaceDownload')}</Button>}<Button onClick={close}>{preview.loading ? tr('uiCancel') : tr('uiOffAgentCenter')}</Button></DialogFooter>
    </DialogContent></Dialog>}
  </>
}
