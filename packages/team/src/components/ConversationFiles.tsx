import { currentLanguage } from '../language'
import { localText } from '../language'
import { useMessages } from '../messages.i18n'
import { usePanelVisible } from './sidepanel/visibility'
import { useSidePanel } from './sidepanel/context'
import { useCallback, useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react'
import { ChevronRight, Download, FileText, Folder, FolderOpen, LoaderCircle, Maximize2, MessageSquarePlus, MoreHorizontal, Pencil, Plus, RefreshCw, Search, Upload, X } from 'lucide-react'
import { api, nativeProjectFile, peekWorkspaceDirectory, downloadWorkspaceFile, type Artifact, type FileShareResult, type WorkspaceFile } from '../api'
import { filePreviewKind, isWithinFilePath, remapFilePath, sortedFileEntries, type FilePreviewKind } from '../fileBrowserState'
import { cn } from '../lib/utils'
import { Button } from './ui/button'
import { Input } from './ui/input'
import { Textarea } from './ui/textarea'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from './ui/dialog'
import { Popover, PopoverContent, PopoverTrigger } from './ui/popover'
import { ChatMarkdown } from './chat/ChatMarkdown'
import { WorkArtifacts } from './WorkArtifacts'
import { fileTransferProgress } from './MessageAttachments'

export type ConversationFileReference = { roomId?: string; parentWorkspaceId?: string; location?: string; workspaceId: string; sessionId?: string | null; path: string; name: string; excerpt?: string }
export type ConversationFilesProps = {
  onReselectProject?: () => void
  project?: import('@synbeat/types').NativeRuntimeSelection
  initialFile?: WorkspaceFile; locationLabel?:string; treeOnly?: boolean
  workspaceId: string; sessionId?: string | null; title: ReactNode; revision?: number
  onShareFile?: (file: WorkspaceFile) => Promise<FileShareResult>; readOnly?: boolean; onDirtyChange?: (dirty: boolean) => void
  onChanged: () => void; onReferenceFile?: (file: ConversationFileReference) => void
  roomId?: string; artifacts?: Artifact[]
}
type OpenFile = { entry: WorkspaceFile; kind: FilePreviewKind; loading?: boolean; progress?: string; text?: string; url?: string; error?: string }
type FileAction = { kind: 'file' | 'folder' | 'rename' | 'move' | 'remove'; entry?: WorkspaceFile; value: string; content: string }
const messageOf = (error: unknown) => error instanceof Error ? error.message : localText("File operation failed. Try again.", "文件操作失败，请重试")
const baseName = (entry: WorkspaceFile) => entry.name || entry.path.split('/').pop() || entry.path

/** Mounted with a workspace/session key: no tree cache, preview or response crosses scopes. */
export function ConversationFiles({ project, onReselectProject, initialFile, locationLabel, treeOnly = false, workspaceId, sessionId, title, revision = 0, onChanged, onReferenceFile, roomId, artifacts = [], readOnly: forcedReadOnly, onDirtyChange, onShareFile }: ConversationFilesProps) {
  const tr = useMessages()
  const visible=usePanelVisible()
  const panel=useSidePanel()
  const [directories, setDirectories] = useState<Record<string, WorkspaceFile[]>>(() => { const cached = !project && peekWorkspaceDirectory(workspaceId, '', sessionId); const result: Record<string, WorkspaceFile[]> = {}; if (cached) result[''] = sortedFileEntries(cached.entries); return result })
  const [expanded, setExpanded] = useState<string[]>([])
  const expandedRef = useRef(expanded); expandedRef.current = expanded
  const [directory, setDirectory] = useState('')
  const [directoryErrors, setDirectoryErrors] = useState<Record<string, {message:string;conflict:boolean}>>({})
  const [pending, setPending] = useState<string[]>([])
  const [query, setQuery] = useState('')
  const [tabs, setTabs] = useState<OpenFile[]>([])
  const [activePath, setActivePath] = useState('')
  const viewedPaths = useRef<string[]>([])
  const selectPath = (path: string) => {
    viewedPaths.current = [...viewedPaths.current.filter(item => item !== path), path]
    setActivePath(path)
  }
  const active = tabs.find(tab => tab.entry.path === activePath)
  const [menu, setMenu] = useState('')
  const [action, setAction] = useState<FileAction | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [dragging, setDragging] = useState(false)
  const [enlarged, setEnlarged] = useState(false)
  const uploadRef = useRef<HTMLInputElement>(null)
  const previewRef = useRef<HTMLDivElement>(null)
  const alive = useRef(true)
  const requests = useRef(new Map<string, number>())
  const inFlight = useRef(new Set<string>())
  const fileRequests = useRef(new Map<string, number>())
  const fileControllers = useRef(new Map<string, AbortController>())
  const downloadController = useRef<AbortController | null>(null)
  const [downloadProgress, setDownloadProgress] = useState('')
  const urls = useRef(new Map<string, string>())
  const deviceFiles = workspaceId.startsWith('device-files:')
  const readOnly = !!project || (forcedReadOnly ?? deviceFiles)
  const [editing, setEditing] = useState<{ path: string; text: string; original: string } | null>(null)
  useEffect(() => { onDirtyChange?.(Boolean(editing)); return () => onDirtyChange?.(false) }, [Boolean(editing), onDirtyChange])
  const protectedEntry = (entry: WorkspaceFile) => readOnly || deviceFiles || Boolean(entry.protected || entry.workspace_id)
  useEffect(() => {
    alive.current = true
    const currentUrls = urls.current
    const controllers = fileControllers.current
    return () => { alive.current = false; controllers.forEach(controller => controller.abort()); downloadController.current?.abort(); currentUrls.forEach(url => URL.revokeObjectURL(url)); currentUrls.clear() }
  }, [])

  const loadDirectory = useCallback(async (path: string, silent = false) => {
    if (silent && inFlight.current.has(path)) return
    inFlight.current.add(path)
    const version = (requests.current.get(path) || 0) + 1
    requests.current.set(path, version)
    if (!silent) setPending(current => current.includes(path) ? current : [...current, path])
    try {
      const result = project ? await nativeProjectFile(project, 'directory', path) : await api.workspaceDirectory(workspaceId, path, sessionId)
      if (!alive.current || requests.current.get(path) !== version) return
      setDirectories(current => ({ ...current, [path]: sortedFileEntries(result.entries || []) }))
      setDirectoryErrors(current => { const next = { ...current }; delete next[path]; return next })
      if (result.notice && !silent) setNotice(result.notice)
    } catch (reason) {
      if (alive.current && requests.current.get(path) === version) {
        const status = reason instanceof Error && 'status' in reason ? Number(reason.status) : 0
        const conflict = !!project && status === 409
        setDirectoryErrors(current => ({ ...current, [path]: {message:messageOf(reason),conflict} }))
        if (conflict || [401,403,404].includes(status)) setDirectories(current => ({ ...current, [path]: [] }))
      }
    } finally {
      if (requests.current.get(path) === version) { inFlight.current.delete(path); if (alive.current) setPending(current => current.filter(item => item !== path)) }
    }
  }, [workspaceId, sessionId, project])
  const refresh = useCallback(async (silent = false) => {
    await Promise.all(['', ...expandedRef.current].map(path => loadDirectory(path, silent)))
  }, [loadDirectory])
  const showTree = visible && !initialFile
  useEffect(() => { if (showTree) void refresh() }, [refresh, revision, showTree])
  useEffect(() => {
    if (!showTree || project) return
    const timer = window.setInterval(() => { if (document.visibilityState === 'visible' && !busy) void refresh(true) }, 4000)
    return () => window.clearInterval(timer)
  }, [refresh, busy, showTree, project])
  const toggleDirectory = (entry: WorkspaceFile) => {
    setDirectory(entry.path)
    if (expanded.includes(entry.path)) setExpanded(current => current.filter(path => !isWithinFilePath(path, entry.path)))
    else { setExpanded(current => [...current, entry.path]); void loadDirectory(entry.path) }
  }
  const download = async (entry: WorkspaceFile) => {
    if (downloadController.current) return
    const controller = new AbortController(); downloadController.current = controller
    setDownloadProgress(tr('mobileBusy'))
    try {
      const blob = await downloadWorkspaceFile(workspaceId, entry.path, sessionId, { signal: controller.signal, onProgress: (loaded, total) => { if (alive.current) setDownloadProgress(fileTransferProgress(loaded, total)) } }, project)
      if (controller.signal.aborted) return
      const url = URL.createObjectURL(blob), link = document.createElement('a')
      link.href = url; link.download = baseName(entry) + (entry.is_dir ? '.zip' : ''); link.click()
      window.setTimeout(() => URL.revokeObjectURL(url), 1000)
      if (alive.current) setNotice(tr('workspaceCheckYourBrowserSDownloadsListFor'))
    } catch (reason) { if (alive.current && !controller.signal.aborted) setError(messageOf(reason)) }
    finally { if (downloadController.current === controller) { downloadController.current = null; if (alive.current) setDownloadProgress('') } }
  }
  const closeTab = (path: string) => {
    if (editing?.path === path) { setNotice(tr('workspaceSaveOrCancelYourEditsFirst')); return }
    fileControllers.current.get(path)?.abort(); fileControllers.current.delete(path)
    fileRequests.current.set(path, (fileRequests.current.get(path) || 0) + 1)
    const url = urls.current.get(path); if (url) URL.revokeObjectURL(url); urls.current.delete(path)
    viewedPaths.current = viewedPaths.current.filter(item => item !== path && tabs.some(tab => tab.entry.path === item))
    setTabs(current => current.filter(tab => tab.entry.path !== path))
    if (activePath === path) setActivePath(viewedPaths.current.at(-1) || '')
  }
  const open = async (entry: WorkspaceFile, reload = false) => {
    if (editing) { setNotice(tr('workspaceSaveOrCancelYourEditsFirst')); return }
    if (entry.is_dir) { toggleDirectory(entry); return }
    if(panel && !initialFile && !reload) { panel.open({id:JSON.stringify(['file',workspaceId,sessionId||'',entry.path]),kind:'file',title:baseName(entry),entry,props:{workspaceId,sessionId,project,locationLabel,title:baseName(entry),readOnly,onChanged,onReferenceFile,onShareFile}});return }
    if (!reload && !tabs.some(tab => tab.entry.path === entry.path) && tabs.length >= 8) { setNotice(tr('workspaceYouCanOpenUpTo8Files')); return }
    selectPath(entry.path); setError('')
    if (!reload && tabs.some(tab => tab.entry.path === entry.path)) return
    const kind = filePreviewKind(entry.path, entry.size)
    const version = (fileRequests.current.get(entry.path) || 0) + 1
    fileRequests.current.set(entry.path, version)
    setTabs(current => {
      const next = current.filter(tab => tab.entry.path !== entry.path)
      return [...next, { entry, kind, loading: kind !== 'download' }]
    })
    const update = (patch: Partial<OpenFile>) => {
      if (alive.current && fileRequests.current.get(entry.path) === version) setTabs(current => current.map(tab => tab.entry.path === entry.path ? { ...tab, ...patch, loading: false } : tab))
    }
    if (kind === 'download') return
    fileControllers.current.get(entry.path)?.abort()
    const controller = new AbortController(); fileControllers.current.set(entry.path, controller)
    try {
      if (kind === 'text' || kind === 'markdown') {
        const result = project ? await nativeProjectFile(project, 'read', entry.path, controller.signal) : await api.readWorkspaceFile(workspaceId, entry.path, sessionId, controller.signal)
        update({ text: result.content })
      } else {
        const blob = await downloadWorkspaceFile(workspaceId, entry.path, sessionId, { signal: controller.signal, onProgress: (loaded, total) => {
          if (alive.current && fileRequests.current.get(entry.path) === version) setTabs(current => current.map(tab => tab.entry.path === entry.path ? { ...tab, progress: fileTransferProgress(loaded, total) } : tab))
        } }, project)
        if (!alive.current || fileRequests.current.get(entry.path) !== version) return
        const old = urls.current.get(entry.path); if (old) URL.revokeObjectURL(old)
        // Blob download endpoints use octet-stream; set a viewer MIME explicitly.
        const extension = entry.path.split('.').at(-1)?.toLowerCase() || ''
        const imageTypes: Record<string, string> = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', svg: 'image/svg+xml', bmp: 'image/bmp', avif: 'image/avif' }
        const media = new Blob([blob], { type: kind === 'pdf' ? 'application/pdf' : imageTypes[extension] || blob.type })
        const url = URL.createObjectURL(media); urls.current.set(entry.path, url); update({ url })
      }
    } catch (reason) { if (!controller.signal.aborted) update({ error: messageOf(reason) }) }
    finally { if (fileControllers.current.get(entry.path) === controller) fileControllers.current.delete(entry.path) }
  }
  useEffect(()=>{if(initialFile)void open(initialFile)},[])
  const upload = async (files: File[]) => {
    if (busy || readOnly || editing || !files.length) return
    setBusy(true); setError(''); setNotice('')
    try {
      for (const file of files) await api.uploadWorkspaceFile(workspaceId, file, directory, sessionId)
      if (alive.current) { await refresh(); setNotice(tr('workspaceFilesUploaded', { count: files.length })); onChanged() }
    } catch (reason) { if (alive.current) setError(messageOf(reason)) }
    finally { if (alive.current) setBusy(false); if (uploadRef.current) uploadRef.current.value = '' }
  }
  const beginAction = (kind: FileAction['kind'], entry?: WorkspaceFile) => {
    if (editing) { setNotice(tr('workspaceSaveOrCancelYourEditsFirst')); return }
    setMenu(''); setError('')
    setAction({ kind, entry, value: entry ? kind === 'move' ? entry.path : baseName(entry) : '', content: '' })
  }
  const performAction = async () => {
    if (!action || busy || readOnly || deviceFiles || (action.entry && protectedEntry(action.entry))) return
    const value = action.value.trim(), source = action.entry?.path
    if (!value && action.kind !== 'remove') return
    setBusy(true); setError('')
    try {
      if (['file', 'folder', 'rename'].includes(action.kind) && (/[\\/]/.test(value) || value === '.' || value === '..')) throw new Error(tr('workspaceEnterAFileOrFolderNameWithout'))
      let destination = ''
      if (action.kind === 'file') await api.createWorkspaceFile(workspaceId, [directory, value].filter(Boolean).join('/'), action.content, sessionId)
      else if (action.kind === 'folder') await api.createWorkspaceDirectory(workspaceId, [directory, value].filter(Boolean).join('/'), sessionId)
      else if (action.kind === 'remove') await api.removeWorkspaceFile(workspaceId, source!, sessionId)
      else {
        destination = action.kind === 'move' ? value : [...source!.split('/').slice(0, -1), value].join('/')
        await api.moveWorkspaceFile(workspaceId, source!, destination, sessionId)
      }
      if (!alive.current) return
      if (source) {
        // Invalidate old directory reads and preview loads before refreshing.
        for (const path of requests.current.keys()) if (isWithinFilePath(path, source)) { requests.current.set(path, (requests.current.get(path) || 0) + 1); inFlight.current.delete(path) }
        setPending(current => current.filter(path => !isWithinFilePath(path, source)))
        for (const path of fileRequests.current.keys()) if (isWithinFilePath(path, source)) { fileRequests.current.set(path, (fileRequests.current.get(path) || 0) + 1); const url = urls.current.get(path); if (url) URL.revokeObjectURL(url); urls.current.delete(path) }
        setTabs(current => current.filter(tab => !isWithinFilePath(tab.entry.path, source)))
        if (isWithinFilePath(activePath, source)) setActivePath('')
        const nextExpanded = expandedRef.current.filter(path => !isWithinFilePath(path, source))
        expandedRef.current = nextExpanded; setExpanded(nextExpanded)
        setDirectories(current => Object.fromEntries(Object.entries(current).filter(([path]) => !isWithinFilePath(path, source))))
        if (isWithinFilePath(directory, source)) setDirectory(destination ? remapFilePath(directory, source, destination) : '')
      }
      setAction(null); await refresh(); onChanged(); setNotice(tr('workspaceFileOperationComplete'))
    } catch (reason) { if (alive.current) setError(messageOf(reason)) }
    finally { if (alive.current) setBusy(false) }
  }
  const reference = () => {
    if (!active || !onReferenceFile || workspaceId.startsWith('device-files:')) return
    const selection = window.getSelection()
    const excerpt = selection?.rangeCount && selection.anchorNode && selection.focusNode && previewRef.current?.contains(selection.anchorNode) && previewRef.current.contains(selection.focusNode) ? selection.toString().slice(0, 4000) : undefined
    setEnlarged(false)
    onReferenceFile({ workspaceId, sessionId, path: active.entry.path, name: baseName(active.entry), excerpt: excerpt || undefined })
    setNotice(tr('workspaceFileReferenceAddedToTheCurrentDraft'))
  }
  const share = async (entry: WorkspaceFile) => {
    if (!onShareFile || readOnly || busy || editing || entry.is_dir) return
    setMenu(''); setBusy(true); setError(''); setNotice('')
    try {
      const result = await onShareFile(entry)
      if (!alive.current) return
      setNotice(result.published ? tr('workspaceSharedToGroupFiles', { path: result.items[0]?.path || baseName(entry) }) : tr('workspaceGroupFilesAlreadyContainAnIdenticalCopy'))
      onChanged()
    } catch (reason) { if (alive.current) setError(messageOf(reason)) }
    finally { if (alive.current) setBusy(false) }
  }
  const menuFor = (entry: WorkspaceFile) => <Popover open={menu === entry.path} onOpenChange={value => setMenu(value ? entry.path : '')}><PopoverTrigger asChild><Button variant="ghost" size="icon-sm" aria-label={tr('workspaceActionsFor', { name: baseName(entry) })} disabled={busy}><MoreHorizontal /></Button></PopoverTrigger><PopoverContent align="end" className="w-40 p-1"><button type="button" className="w-full rounded-md px-3 py-2 text-left text-xs hover:bg-secondary" onClick={() => { setMenu(''); void download(entry) }}>{entry.is_dir ? tr('workspaceDownloadZIP') : tr('workspaceDownload')}</button>{onShareFile && !entry.is_dir && <button type="button" disabled={readOnly || Boolean(editing)} className="w-full rounded-md px-3 py-2 text-left text-xs hover:bg-secondary disabled:cursor-not-allowed disabled:text-muted-foreground/50" onClick={() => void share(entry)}>{tr('workspaceShareToGroupFiles')}</button>}{!protectedEntry(entry) && <>{(['rename', 'move', 'remove'] as const).map(kind => <button type="button" key={kind} className={cn('w-full rounded-md px-3 py-2 text-left text-xs hover:bg-secondary', kind === 'remove' && 'text-destructive')} onClick={() => beginAction(kind, entry)}>{kind === 'rename' ? tr('rename') : kind === 'move' ? tr('workspaceMoveTo') : tr('uiDeleteWorkbenchSchedules')}</button>)}</>}</PopoverContent></Popover>
  const row = (entry: WorkspaceFile, depth: number, search = false) => <div key={entry.path} role={search ? undefined : 'treeitem'} aria-expanded={entry.is_dir ? expanded.includes(entry.path) : undefined} aria-selected={!entry.is_dir ? activePath === entry.path : undefined}>
    <div className={cn('flex min-w-0 items-center gap-1 rounded-lg py-1 pr-1 transition-colors', activePath === entry.path || (entry.is_dir && directory === entry.path) ? 'bg-primary/10' : 'hover:bg-secondary/70')} style={{ paddingLeft: Math.min(depth, 8) * 12 + 3 }}><button type="button" data-file-path={entry.path} className="flex min-w-0 flex-1 items-center gap-1.5 py-1.5 text-left" onClick={() => void open(entry)}>{entry.is_dir ? <ChevronRight className={cn('size-3 shrink-0 text-muted-foreground', expanded.includes(entry.path) && 'rotate-90')} /> : <span className="w-3 shrink-0" />}{entry.is_dir ? expanded.includes(entry.path) ? <FolderOpen className="size-4 shrink-0 text-primary" /> : <Folder className="size-4 shrink-0 text-primary" /> : <FileText className="size-4 shrink-0 text-muted-foreground" />}<span className="min-w-0 flex-1"><span className="block truncate text-xs" title={entry.path}>{baseName(entry)}</span>{search && <small className="block truncate text-[11px] text-muted-foreground">{entry.path}</small>}</span></button>{menuFor(entry)}</div>
    {!search && entry.is_dir && expanded.includes(entry.path) && <div role="group">{tree(entry.path, depth + 1)}</div>}
  </div>
  function tree(path: string, depth: number): ReactNode {
    return <>{pending.includes(path) && !directories[path] && <p role="status" className="flex items-center gap-1 p-2 text-[11px] text-muted-foreground"><LoaderCircle className="size-3 animate-spin" />{tr('uiLoadingAgentDrawer')}</p>}{directoryErrors[path] && <div role="alert" className="p-2 text-[11px] text-destructive">{directoryErrors[path].message}{directoryErrors[path].conflict && onReselectProject ? <Button variant="ghost" size="sm" onClick={onReselectProject}>{localText("Choose folder again","重新选择目录")}</Button> : <Button variant="ghost" size="sm" onClick={() => void loadDirectory(path)}>{tr('uiRetry')}</Button>}</div>}{directories[path]?.map(entry => row(entry, depth))}{!directoryErrors[path] && directories[path]?.length === 0 && <p className="px-5 py-2 text-[11px] text-muted-foreground">{tr('workspaceEmptyFolder')}</p>}</>
  }
  const searched = [...new Map(Object.values(directories).flat().filter(entry => `${baseName(entry)} ${entry.path}`.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase())).map(entry => [entry.path, entry])).values()]
  const treeKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const buttons = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('button[data-file-path]')).filter(button => button.offsetParent !== null)
    const index = buttons.indexOf(event.target as HTMLButtonElement)
    if (index < 0) return
    const path = buttons[index].dataset.filePath!, entry = Object.values(directories).flat().find(item => item.path === path)
    if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) {
      event.preventDefault()
      buttons[event.key === 'Home' ? 0 : event.key === 'End' ? buttons.length - 1 : Math.max(0, Math.min(buttons.length - 1, index + (event.key === 'ArrowDown' ? 1 : -1)))]?.focus()
    } else if (event.key === 'ArrowRight' && entry?.is_dir) {
      event.preventDefault()
      if (!expanded.includes(path)) toggleDirectory(entry)
      else buttons[index + 1]?.focus()
    } else if (event.key === 'ArrowLeft') {
      event.preventDefault()
      if (entry?.is_dir && expanded.includes(path)) toggleDirectory(entry)
      else { const parent = path.split('/').slice(0, -1).join('/'); buttons.find(button => button.dataset.filePath === parent)?.focus() }
    }
  }
  const saveEdit = async () => {
    if (!editing || readOnly || busy) return
    setBusy(true); setError('')
    try {
      await api.updateWorkspaceFile(workspaceId, editing.path, editing.text, editing.original, sessionId)
      if (!alive.current) return
      setTabs(current => current.map(tab => tab.entry.path === editing.path ? { ...tab, text: editing.text } : tab))
      setEditing(null); setNotice(tr('workspaceSaved')); await refresh(); onChanged()
    } catch (reason) { if (alive.current) setError(messageOf(reason)) }
    finally { if (alive.current) setBusy(false) }
  }
  const inlineBrowser = !initialFile && !treeOnly && !panel
  const latestEntry = active ? Object.values(directories).flat().find(entry => entry.path === active.entry.path) : undefined
  const changed = Boolean(active && latestEntry && (latestEntry.mtime !== active.entry.mtime || latestEntry.size !== active.entry.size))
  const preview = <div data-testid="file-preview" className="min-w-0 space-y-3">
    {active ? <><div className="flex flex-wrap items-center justify-between gap-2 border-b border-border pb-2"><div className="min-w-0"><strong className="block break-all text-xs">{active.entry.path}</strong><small className="text-[11px] text-muted-foreground">{Math.max(1, Math.round(active.entry.size / 1024))} KB{active.entry.mtime ? ` · ${new Date(active.entry.mtime * 1000).toLocaleString(currentLanguage())}` : ''}</small></div><div className="flex flex-wrap gap-1">{!enlarged && <Button variant="ghost" size="icon-sm" aria-label={tr('workspaceEnlargePreview')} title={tr('workspaceEnlargePreview')} onClick={() => setEnlarged(true)}><Maximize2 /></Button>}{!readOnly && !editing && active.text !== undefined && !active.loading && !active.error && <Button variant="ghost" size="icon-sm" aria-label={tr('workspaceEditFile')} onClick={() => setEditing({ path: active.entry.path, text: active.text!, original: active.text! })}><Pencil /></Button>}<Button variant="ghost" size="icon-sm" aria-label={tr('workspaceRefreshPreview')} onClick={() => void open(latestEntry || active.entry, true)}><RefreshCw /></Button><Button variant="ghost" size="icon-sm" aria-label={tr('workspaceDownloadCurrentFile')} onClick={() => void download(active.entry)}><Download /></Button></div></div>{changed && <Button variant="secondary" size="sm" className="w-full" onClick={() => void open(latestEntry!, true)}>{tr('workspaceFileUpdatedRefreshPreview')}</Button>}{editing?.path === active.entry.path ? <div className="space-y-2"><Textarea aria-label={tr('workspaceEditFileContents')} className="min-h-[260px] font-mono text-xs" value={editing.text} onChange={event => setEditing(current => current ? { ...current, text: event.target.value } : null)} disabled={busy} /><div className="flex justify-end gap-2"><Button size="sm" variant="secondary" disabled={busy} onClick={() => setEditing(null)}>{tr('workspaceCancelEditing')}</Button><Button size="sm" disabled={busy || readOnly} onClick={() => void saveEdit()}>{tr('workspaceSaveChanges')}</Button></div></div> : active.loading ? <p role="status" className="flex items-center gap-2 py-10 text-xs text-muted-foreground"><LoaderCircle className="size-4 animate-spin" />{tr('workspaceReadingFile2')}{active.progress && <span> · {active.progress}</span>}</p> : active.error ? <div role="alert" className="py-4 text-xs text-destructive">{active.error}<Button variant="ghost" size="sm" onClick={() => void open(active.entry, true)}>{tr('uiRetry')}</Button></div> : <div ref={previewRef} className="min-w-0 overflow-x-auto rounded-xl bg-secondary/30 p-3">{active.kind === 'markdown' ? <ChatMarkdown>{active.text || ''}</ChatMarkdown> : active.kind === 'text' ? <pre className="whitespace-pre-wrap break-words text-xs leading-relaxed">{active.text}</pre> : active.kind === 'image' && active.url ? <img src={active.url} alt={baseName(active.entry)} className="mx-auto max-h-[60vh] max-w-full object-contain" /> : active.kind === 'pdf' && active.url ? <iframe title={baseName(active.entry)} src={active.url} className="h-[480px] w-full rounded-lg border border-border" /> : <div className="space-y-3 py-8 text-center text-xs text-muted-foreground"><FileText className="mx-auto size-7" /><p>{active.entry.size > 256 * 1024 ? tr('workspaceThisFileIsTooLargeOrCannot') : tr('workspaceThisFormatCannotBePreviewedHereDownload')}</p><Button variant="secondary" size="sm" onClick={() => void download(active.entry)}><Download />{tr('workspaceDownloadToView')}</Button></div>}</div>}{onReferenceFile && <Button variant="secondary" size="sm" className="w-full" onMouseDown={event => event.preventDefault()} onClick={reference}><MessageSquarePlus />{tr('workspaceReferenceInThisChat')}</Button>}</> : <div className="py-7 text-center text-xs text-muted-foreground">{tr('workspaceSelectAFileToPreviewHere')}</div>}
  </div>
  return <section data-testid="conversation-files" data-workspace-id={workspaceId} data-session-id={sessionId || ''} className={cn('conversation-file-browser min-w-0', dragging && 'rounded-xl ring-2 ring-primary')} onDragOver={event => { if (event.dataTransfer.types.includes('Files')) { event.preventDefault(); if (!readOnly) setDragging(true) } }} onDragLeave={event => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDragging(false) }} onDrop={event => { event.preventDefault(); setDragging(false); if (readOnly) setError(tr('workspaceThisSpaceIsReadOnlyUploadsAre')); else void upload(Array.from(event.dataTransfer.files)) }}>
    {downloadProgress && <p role="status" className="flex items-center gap-2 text-xs text-muted-foreground"><LoaderCircle className="size-3 animate-spin" />{tr('workspaceDownloading3')} {downloadProgress}<Button variant="ghost" size="sm" onClick={() => { downloadController.current?.abort(); downloadController.current = null; setDownloadProgress('') }}>{tr('uiCancel')}</Button></p>}
    <div className={inlineBrowser ? "conversation-file-layout" : undefined}><div className={cn(initialFile && 'hidden',"conversation-file-navigation min-w-0 space-y-3")}>
    <header className="flex items-center justify-between gap-2"><div className="min-w-0"><h3 className="text-xs font-semibold">{title}</h3><button type="button" className="block max-w-full truncate text-left text-[11px] text-muted-foreground hover:text-primary" onClick={() => setDirectory('')} title={tr('workspaceClickToSwitchToTheRootFolder')}>{readOnly ? tr('workspaceCurrentLocation') : deviceFiles ? tr('workspaceUploadLocation') : tr('workspaceUploadAndCreationLocation')}：/{directory}</button></div><div className="flex shrink-0 gap-0.5"><Button variant="ghost" size="icon-sm" aria-label={tr('workspaceRefreshFiles')} onClick={() => void refresh()}><RefreshCw className={pending.length ? 'animate-spin' : ''} /></Button>{!readOnly && <>{!deviceFiles && <Popover><PopoverTrigger asChild><Button variant="ghost" size="icon-sm" aria-label={tr('uiNew')} disabled={readOnly || busy}><Plus /></Button></PopoverTrigger><PopoverContent align="end" className="w-36 p-1"><Button variant="ghost" size="sm" className="w-full justify-start" onClick={() => beginAction('file')}>{tr('workspaceNewFile')}</Button><Button variant="ghost" size="sm" className="w-full justify-start" onClick={() => beginAction('folder')}>{tr('workspaceNewFolder')}</Button></PopoverContent></Popover>}<Button variant="ghost" size="icon-sm" aria-label={tr('workspaceUploadFiles')} disabled={readOnly || busy} onClick={() => uploadRef.current?.click()}><Upload /></Button><input ref={uploadRef} type="file" multiple hidden onChange={event => void upload(Array.from(event.target.files || []))} /></>}</div></header>
    <label className="relative block"><Search className="absolute left-2.5 top-2.5 size-3.5 text-muted-foreground" /><Input aria-label={tr('workspaceSearchLoadedFiles')} className="h-9 pl-8 text-xs" placeholder={tr('workspaceSearchLoadedFiles')} value={query} onChange={event => setQuery(event.target.value)} /></label>
    {readOnly && !project && <p className="text-[11px] text-muted-foreground">{tr('workspaceReadOnlySpace')}</p>}
    {error && !action && <p role="alert" className="break-words text-xs text-destructive">{error}</p>}
    {notice && <p role="status" className="text-[11px] text-muted-foreground">{notice}</p>}
    {dragging && <p className="rounded-lg bg-primary/10 p-3 text-center text-xs text-primary">{tr('workspaceReleaseToUploadTo')}{directory}</p>}
    <div role="tree" aria-label={tr('workspaceConversationFiles')} className={cn("min-w-0", inlineBrowser && "max-h-[320px] overflow-y-auto")} onKeyDown={treeKeyDown}>{query.trim() ? searched.length ? sortedFileEntries(searched).map(entry => row(entry, 0, true)) : <p className="py-5 text-center text-xs text-muted-foreground">{tr('workspaceNoMatchesInLoadedFolders')}</p> : tree('', 0)}</div>
    </div><div className={cn("conversation-file-content min-w-0 space-y-3", (treeOnly || (panel && !initialFile && !artifacts.length)) && "hidden")}>
    {initialFile && error && !action && <p role="alert" className="break-words text-xs text-destructive">{error}</p>}
    {initialFile && notice && <p role="status" className="text-[11px] text-muted-foreground">{notice}</p>}
    {tabs.length > 0 && <>{!initialFile && <div role="group" aria-label={tr('workspaceOpenFiles')} className="flex flex-wrap gap-1 border-t border-border pt-3">{tabs.map(tab => <div key={tab.entry.path} className={cn('flex max-w-full items-center rounded-lg border', activePath === tab.entry.path ? 'border-primary/30 bg-primary/10' : 'border-border')}><button type="button" aria-pressed={activePath === tab.entry.path} className="min-w-0 truncate px-2 py-1.5 text-xs" title={tab.entry.path} onClick={() => selectPath(tab.entry.path)}>{baseName(tab.entry)}</button><button type="button" aria-label={tr('workspaceClose', { name: baseName(tab.entry) })} className="shrink-0 rounded-md p-1.5 text-muted-foreground hover:bg-secondary" onClick={() => closeTab(tab.entry.path)}><X className="size-3" /></button></div>)}</div>}{!enlarged && preview}</>}
    {!tabs.length && (!panel || initialFile) && preview}
    {roomId && artifacts.length > 0 && <details className="border-t border-border pt-3"><summary className="cursor-pointer text-xs">{tr('workspaceCurrentWorkOutputs')} {artifacts.length}</summary><WorkArtifacts key={artifacts.map(item => item.id).join(':')} items={artifacts} roomId={roomId} onChanged={onChanged} /></details>}
    </div></div>
    <Dialog open={enlarged} onOpenChange={setEnlarged}><DialogContent className="flex max-h-[90dvh] max-w-[980px] flex-col"><DialogHeader><DialogTitle>{tr('workspaceFilePreview')}</DialogTitle><DialogDescription>{active ? baseName(active.entry) : tr('workspaceSelectAFileToViewItsContents')}</DialogDescription></DialogHeader><div className="min-h-0 overflow-y-auto">{enlarged && preview}</div></DialogContent></Dialog>
    <Dialog open={Boolean(action)} onOpenChange={value => { if (!value && !busy) { setAction(null); setError('') } }}><DialogContent className="max-w-[440px]"><DialogHeader><DialogTitle>{action?.kind === 'file' ? tr('workspaceNewFile') : action?.kind === 'folder' ? tr('workspaceNewFolder') : action?.kind === 'rename' ? tr('rename') : action?.kind === 'move' ? tr('workspaceMoveFile') : tr('workspaceDeleteFile')}</DialogTitle><DialogDescription>{action?.kind === 'remove' ? tr('workspaceDeleteThisWillDeleteTheOriginalFile2', { name: action.entry ? baseName(action.entry) : '' }) : action?.kind === 'move' ? tr('workspaceEnterTheFullDestinationPathRelativeTo') : tr('workspaceSaveLocation', { folder: directory })}</DialogDescription></DialogHeader>{action?.kind !== 'remove' && <Input aria-label={tr('workspaceFileNameOrPath')} value={action?.value || ''} disabled={busy} onChange={event => setAction(current => current ? { ...current, value: event.target.value } : current)} />}{action?.kind === 'file' && <Textarea aria-label={tr('workspaceNewFileContents')} placeholder={tr('workspaceFileContentsOptional')} maxLength={256 * 1024} rows={5} value={action.content} disabled={busy} onChange={event => setAction(current => current ? { ...current, content: event.target.value } : current)} />}{error && <p role="alert" className="text-xs text-destructive">{error}</p>}<DialogFooter><Button variant="secondary" disabled={busy} onClick={() => { setAction(null); setError('') }}>{tr('uiCancel')}</Button><Button variant={action?.kind === 'remove' ? 'destructive' : 'default'} disabled={busy || (action?.kind !== 'remove' && !action?.value.trim())} onClick={() => void performAction()}>{busy ? tr('workspaceProcessing2') : action?.kind === 'remove' ? tr('workspaceDeleteFile') : action?.kind === 'rename' ? tr('saveName') : action?.kind === 'move' ? tr('workspaceMove') : tr('uiCreate')}</Button></DialogFooter></DialogContent></Dialog>
  </section>
}
