import { serviceError } from '../serviceErrors'
import { localText, currentLanguage } from '../language'
import { useEffect, useState, useSyncExternalStore } from 'react'
import { Download, RefreshCw } from 'lucide-react'
import { appUpdates, startAppUpdates, supportsAppUpdates } from '../mobileAppUpdates'
import { Button } from './ui/button'
import { InsetGroup, Section, SettingRow } from './ui/detail-primitives'
import { Input } from './ui/input'
import { Label } from './ui/label'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from './ui/dialog'

function UpdateControls() {
  const controller = appUpdates()
  const { info, checking, working, error, status } = useSyncExternalStore(controller.subscribe, controller.snapshot)
  const [source, setSource] = useState(info?.feedUrl || '')
  useEffect(() => { setSource(info?.feedUrl || '') }, [info?.feedUrl])
  const busy = checking || working || info?.downloading
  const release = info?.available
  const percent = release ? Math.min(100, Math.floor((info?.received || 0) * 100 / release.size)) : 0
  return <div className="space-y-4 text-sm">
    <div className="flex flex-wrap items-center justify-between gap-2"><span className="text-muted-foreground">{localText("Current version", "当前版本")} {info?.version || localText("Loading…", "读取中…")}{info?.channel === 'preview' ? ' ' + localText("· Preview", "· 预览版") : ''}</span><Button variant="outline" size="sm" disabled={busy || !info?.feedUrl} onClick={() => void controller.check(true)}><RefreshCw className={checking ? 'spin' : ''} />{checking ? localText("Checking", "正在检查") : localText("Check for updates", "检查更新")}</Button></div>
    {release && <div className="space-y-3 rounded-xl border border-border bg-muted/30 p-3">
      <div className="flex flex-wrap items-center justify-between gap-2"><strong>{localText("New version", "新版本")} {release.version}</strong><span className="text-xs text-muted-foreground">{(release.size / 1024 / 1024).toFixed(1)} MB</span></div>
      <p className="max-h-48 overflow-y-auto whitespace-pre-wrap break-words text-sm leading-6">{release.releaseNotes || localText("Usability and stability improvements.", "改进体验与稳定性。")}</p>
      {info?.downloading ? <><progress aria-label={localText("Update download progress", "更新下载进度")} className="h-2 w-full" max={100} value={percent} /><div className="flex items-center justify-between"><span>{localText("Downloading", "正在下载")} {percent}%</span><Button variant="outline" size="sm" onClick={() => void controller.cancel()}>{localText("Cancel download", "取消下载")}</Button></div></> : <Button className="min-h-11 w-full" disabled={busy} onClick={() => void (info?.ready ? controller.install() : controller.download())}><Download />{info?.ready ? localText("Install update", "安装更新") : localText("Download update", "下载更新")}</Button>}
      {info?.ready && <p className="text-xs leading-5 text-muted-foreground">{localText("Installation closes the app. Save unsent content first and confirm installation in the system dialog.", "安装会关闭 App，请先保存尚未发送的内容。安装需要你在系统界面确认。")}</p>}
    </div>}
    {error && <p role="alert" className="break-words text-xs leading-5 text-destructive">{serviceError(error)}</p>}
    {status && !error && <p role="status" className="text-xs leading-5 text-muted-foreground">{status}</p>}
    {!info?.feedUrl && <p className="text-xs leading-5 text-muted-foreground">{localText("Enter the update URL provided by the publisher.", "尚未配置更新源，请填写发布方提供的更新信息地址。")}</p>}
    <details className="text-xs"><summary className="min-h-9 cursor-pointer text-muted-foreground">{localText("Update source settings", "更新源设置")}</summary><div className="space-y-2 pt-2"><Label htmlFor="app-update-source">{localText("Update URL", "更新信息地址")}</Label><Input id="app-update-source" type="url" placeholder="https://…/android-preview.json" autoCapitalize="none" spellCheck={false} value={source} disabled={busy} onChange={event => setSource(event.target.value)} /><p className="leading-5 text-muted-foreground">{localText("Use the publisher’s HTTPS URL. It can differ from your Team server. Leave blank to disable automatic checks.", "使用发布方的 HTTPS 地址，可与 Team 服务器不同。留空可关闭自动检查。")}</p><Button variant="outline" disabled={busy || !info || source.trim() === info.feedUrl} onClick={() => void controller.configure(source)}>{localText("Save update source", "保存更新源")}</Button></div></details>
  </div>
}

function UpdateEntry({ compact = false }: { compact?: boolean }) {
  const controller = appUpdates()
  const { info } = useSyncExternalStore(controller.subscribe, controller.snapshot)
  useEffect(() => { void controller.refresh() }, [controller])
  if (compact) return <footer className="flex flex-wrap items-center justify-center gap-x-2 border-t border-border/60 pt-2 text-xs text-muted-foreground" aria-label={localText("App updates", "应用更新")}>
    <span>{info ? (currentLanguage() === 'en' ? `Version ${info.version}` : `版本 ${info.version}`) : localText("Android", "Android 版")}</span><span aria-hidden="true">·</span>
    <button type="button" className="min-h-11 rounded-md px-1 text-xs hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring" onClick={controller.open}>{info?.available ? localText("Update available", "有新版本") : localText("Check for updates", "检查更新")}</button>
  </footer>
  return (
    <Section title={localText("App updates", "应用更新")} ariaLabel={localText("App updates", "应用更新")}>
      <InsetGroup>
        <SettingRow
          label={localText("Version and updates", "版本与更新")}
          description={info?.available ? (currentLanguage() === 'en' ? `Update to ${info.available.version}` : `可更新至 ${info.available.version}`) : info ? `SynBeat ${info.version}` : 'SynBeat Android'}
          control={<Button type="button" variant="outline" size="sm" onClick={controller.open}>{localText("View update", "查看更新")}</Button>}
        />
      </InsetGroup>
    </Section>
  )
}
export function MobileAppUpdateEntry({ compact = false }: { compact?: boolean }) { return supportsAppUpdates() ? <UpdateEntry compact={compact} /> : null }

function UpdateCenter() {
  const controller = appUpdates()
  const { info, notice, open } = useSyncExternalStore(controller.subscribe, controller.snapshot)
  useEffect(startAppUpdates, [])
  return <>
    {notice && !open && <aside role="status" aria-label={localText("App update", "应用新版本")} className="fixed inset-x-3 top-[max(12px,env(safe-area-inset-top))] z-40 mx-auto flex max-w-md flex-wrap items-center gap-2 rounded-xl border border-border bg-card p-3 shadow-float"><span className="flex-1 text-sm">{localText("New version available", "发现新版本")} {info?.available?.version}</span><Button variant="ghost" size="sm" onClick={controller.later}>{localText("Later", "稍后")}</Button><Button size="sm" onClick={controller.open}>{localText("View update", "查看更新")}</Button></aside>}
    <Dialog open={open} onOpenChange={value => { if (!value) controller.later() }}><DialogContent className="max-w-md"><DialogHeader><DialogTitle>{localText("App updates", "应用更新")}</DialogTitle><DialogDescription>{localText("Check automatically. Downloads and installations require your confirmation.", "自动检查新版本，下载和安装由你确认。")}</DialogDescription></DialogHeader><UpdateControls /></DialogContent></Dialog>
  </>
}
export function MobileAppUpdateCenter() { return supportsAppUpdates() ? <UpdateCenter /> : null }
