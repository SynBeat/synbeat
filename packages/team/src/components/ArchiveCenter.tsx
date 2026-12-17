import { useMessages } from '../messages.i18n'
import { useEffect, useRef, useState } from 'react'
import { ArrowLeft } from 'lucide-react'
import { api, downloadWorkspaceFile, type ArchiveEntry } from '../api'
import { LegacyArtifactHistory } from './LegacyArtifactHistory'
import { LegacyMemoryHistory } from './LegacyMemoryHistory'
import { LegacyStateHistory } from './LegacyStateHistory'
import { LegacyWorkHistory } from './LegacyWorkHistory'
import { Alert, AlertDescription, AlertIcon } from './ui/alert'
import { Button } from './ui/button'
import { EmptyCard, InsetGroup, PageHeader } from './ui/detail-primitives'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from './ui/dialog'
import { Input } from './ui/input'
import { NativeSelect } from './ui/native-select'

function getKinds(tr: ReturnType<typeof useMessages>) {
  return { room: tr('workGroupChat'), team: tr('workAgentTeam'), history: tr('workImportedGroupChat'), private: tr('workPrivateWorkChat'), memories: tr('workPrivateMemory'), work: tr('workWorkHistory'), files: tr('workFiles'), states: tr('workStatusAndFollowUp') }
}
const views = { memories: LegacyMemoryHistory, work: LegacyWorkHistory, files: LegacyArtifactHistory, states: LegacyStateHistory }
function getRoles(tr: ReturnType<typeof useMessages>): Record<string, string> {
  return { user: tr('workUser'), userQueued: tr('workQueuedMessage'), assistant: tr('workAgentLabel'), finalAnswer: tr('workFinalReply'), reasoning: tr('workReasoning'), toolCall: tr('workToolCall'), toolResult: tr('workToolResult'), segmentBoundary: tr('workChatSegment') }
}

function ArchiveMessages({ entry, organization }: { entry: ArchiveEntry; organization: string }) {
  const tr = useMessages()
  const roles = getRoles(tr)
  const [items, setItems] = useState<{ id: string; author: string; time: string | null; body: string; files?: { path: string; name: string; workspace: string }[] }[]>([])
  const [cursor, setCursor] = useState<{ before?: number; turn?: number; message?: number }>({})
  const [next, setNext] = useState<typeof cursor | null>(null)
  const [busy, setBusy] = useState(true), [error, setError] = useState(''), [retry, setRetry] = useState(0)
  const room = entry.kind === 'room' || entry.kind === 'team'
  useEffect(() => {
    const ac = new AbortController()
    async function read() {
      if (room) {
        const page = await api.roomMessages(entry.id, ac.signal, cursor.before ? { limit: 50, before: cursor.before } : { limit: 50 })
        if (ac.signal.aborted) return
        const rows = page.items.map(m => ({
          id: m.id || String(m.sequence), author: m.user, time: m.ts, body: m.text,
          files: Array.isArray(m.metadata?.attachments) ? m.metadata.attachments.flatMap(file =>
            file && typeof file.path === 'string' ? [{ path: file.path, name: String(file.name || file.path), workspace: String(file.workspace_id || entry.workspace_id || '') }] : []) : [],
        }))
        setItems(old => cursor.before ? [...rows, ...old] : rows)
        setNext(page.has_more && page.items[0]?.sequence ? { before: page.items[0].sequence } : null)
      } else {
        const after = cursor.turn !== undefined && cursor.message !== undefined ? { turn: cursor.turn, message: cursor.message } : undefined
        const page = await api.legacyContextMessages(entry.id, after, ac.signal, organization)
        if (ac.signal.aborted) return
        const rows = page.items.map(m => ({ id: m.id, author: m.tool_name || roles[m.role] || m.role, time: m.created_at, body: m.content }))
        setItems(old => after ? [...old, ...rows] : rows)
        setNext(page.next)
      }
    }
    setBusy(true); setError('')
    void read().catch(e => { if (!ac.signal.aborted) setError(String(e.message || e)) }).finally(() => { if (!ac.signal.aborted) setBusy(false) })
    return () => ac.abort()
  }, [entry.id, entry.workspace_id, organization, room, cursor, retry])
  async function download(file: { workspace: string; path: string; name: string }) {
    try {
      const blob = await downloadWorkspaceFile(file.workspace, file.path)
      const url = URL.createObjectURL(blob), link = document.createElement('a')
      link.href = url; link.download = file.name; link.click(); setTimeout(() => URL.revokeObjectURL(url), 1000)
    } catch (e) { setError(e instanceof Error ? e.message : tr('workspaceAttachmentDownloadFailed')) }
  }
  const more = next && <Button variant="outline" size="sm" disabled={busy} onClick={() => setCursor(next)}>{room ? tr('workspaceShowEarlierMessages') : tr('workspaceLoadLaterMessages')}</Button>
  return (
    <section className="space-y-3">
      {room && more}
      {items.length > 0 && (
        <InsetGroup>
          {items.map(m => (
            <article key={m.id} className="space-y-2 px-4 py-3.5 text-sm">
              <header className="flex flex-wrap items-baseline justify-between gap-2 text-xs">
                <strong className="font-medium text-foreground">{m.author}</strong>
                <time className="tabular-nums text-muted-foreground">{m.time && new Date(m.time).toLocaleString()}</time>
              </header>
              <p className="m-0 whitespace-pre-wrap break-words text-sm leading-relaxed text-foreground/90">{m.body || tr('workspaceNoText')}</p>
              {m.files && m.files.length > 0 && (
                <div className="flex flex-wrap gap-2 pt-1">
                  {m.files.map((f, i) => <Button key={i} size="sm" variant="outline" onClick={() => void download(f)}>{tr('workspaceDownload')} {f.name}</Button>)}
                </div>
              )}
            </article>
          ))}
        </InsetGroup>
      )}
      {busy && <p role="status" className="text-xs text-muted-foreground">{tr('workspaceLoadingMessages')}</p>}
      {error && <Alert variant="destructive"><AlertIcon variant="destructive" /><AlertDescription className="flex items-center justify-between gap-2 text-xs"><span>{error}</span><Button size="sm" variant="ghost" onClick={() => setRetry(v => v + 1)}>{tr('uiRetry')}</Button></AlertDescription></Alert>}
      {!busy && !error && !items.length && <EmptyCard description={tr('workspaceNoMessages')} />}
      {!room && more}
    </section>
  )
}

export function ArchiveCenter({ organization, onChanged }: { organization: string; onChanged: () => Promise<void> }) {
  const tr = useMessages()
  const kinds = getKinds(tr)
  const [rows, setRows] = useState<ArchiveEntry[]>([]), [entry, select] = useState<ArchiveEntry | null>(null)
  const [kind, setKind] = useState(''), [space, setSpace] = useState(''), [search, setSearch] = useState('')
  const [revision, reload] = useState(0), [error, setError] = useState(''), [loading, setLoading] = useState(true), [saving, setSaving] = useState(false)
  const [offset, setOffset] = useState(0), [spaces, setSpaces] = useState<{ id: string; name: string }[]>([])
  const [pending, setPending] = useState<'restore' | 'delete' | null>(null)
  const listScroll = useRef(0)
  const lastRow = useRef<HTMLButtonElement | null>(null)
  useEffect(() => {
    const ac = new AbortController(); setLoading(true); setError('')
    void api.archiveIndex(organization, ac.signal, { offset: String(offset), kind, space, search: search.trim() })
      .then(page => { if (!ac.signal.aborted) { setRows(page.items); setSpaces(page.spaces); if (!page.items.length && offset) setOffset(Math.max(0, offset - 50)) } })
      .catch(e => { if (!ac.signal.aborted) setError(String(e.message || e)) })
      .finally(() => { if (!ac.signal.aborted) setLoading(false) })
    return () => ac.abort()
  }, [organization, revision, offset, kind, space, search])
  useEffect(() => {
    const pane = lastRow.current?.closest('.settings-detail-pane')?.lastElementChild
    if (pane) pane.scrollTop = entry ? 0 : listScroll.current
    if (!entry) lastRow.current?.focus({ preventScroll: true })
    setPending(null)
  }, [entry])
  useEffect(() => {
    const sync = () => {
      const saved = history.state?.synbeatArchive
      select(saved?.organization === organization ? rows.find(r => r.id === saved.id && r.kind === saved.kind) || null : null)
    }
    window.addEventListener('popstate', sync)
    return () => window.removeEventListener('popstate', sync)
  }, [rows, organization])
  function back() {
    if (history.state?.synbeatArchive?.organization === organization) history.back()
    else select(null)
  }
  async function manage(item: ArchiveEntry, restore: boolean) {
    setSaving(true); setError('')
    try {
      if (restore) await api.restoreWorkspace(organization, item.workspace_id!, item.version!)
      else if (item.can_restore) await api.deleteArchivedRoom(organization, item.id, item.version!)
      else await api.deleteArchivedSession(organization, item.id)
      setPending(null); back(); reload(v => v + 1)
      if (restore) await onChanged()
    } catch (e) { setError(e instanceof Error ? e.message : tr('workspaceActionFailed')) }
    finally { setSaving(false) }
  }
  const Detail = views[kind as keyof typeof views]

  return (
    <section className="space-y-6">
      <PageHeader title={tr('archive')} description={tr('workspaceBrowseArchivedGroupChatsAgentTeamsAnd')} />
      {error && (
        <Alert variant="destructive">
          <AlertIcon variant="destructive" />
          <AlertDescription className="flex items-center justify-between gap-2 text-xs">
            <span>{error}</span>
            <Button size="sm" variant="ghost" onClick={() => reload(v => v + 1)}>{tr('uiRefresh')}</Button>
          </AlertDescription>
        </Alert>
      )}
      <div hidden={!!entry} className="space-y-4">
        <div className="flex flex-wrap items-center gap-2">
          <NativeSelect aria-label={tr('workspaceType')} innerClassName="text-xs" value={kind} onChange={e => { setKind(e.target.value); setOffset(0) }}>
            <option value="">{tr('workspaceAllChats')}</option>
            {Object.entries(kinds).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
          </NativeSelect>
          {!Detail && (
            <>
              <NativeSelect aria-label={tr('workspaceSpace')} innerClassName="text-xs" value={space} onChange={e => { setSpace(e.target.value); setOffset(0) }}>
                <option value="">{tr('workspaceAllVisibleSpaces')}</option>
                {spaces.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
                <option value="unknown">{tr('workspaceSpaceUnknown')}</option>
              </NativeSelect>
              <Input aria-label={tr('workspaceSearchArchivedChats')} maxLength={200} placeholder={tr('workspaceSearchByChatName')} className="w-[210px] max-w-full text-xs" value={search} onChange={e => { setSearch(e.target.value); setOffset(0) }} />
            </>
          )}
        </div>
        {Detail ? (
          <Detail organization={organization} />
        ) : loading ? (
          <InsetGroup padded><p role="status" className="m-0 text-xs text-muted-foreground">{tr('workspaceLoadingArchive')}</p></InsetGroup>
        ) : (
          <div className="space-y-3">
            {rows.length ? (
              <InsetGroup>
                {rows.slice(0, 50).map(row => (
                  <button
                    type="button"
                    className="block w-full cursor-pointer px-4 py-3.5 text-left transition-colors hover:bg-[var(--row-hover)]"
                    key={row.kind + row.id}
                    onClick={e => {
                      lastRow.current = e.currentTarget
                      listScroll.current = e.currentTarget.closest('.settings-detail-pane')?.lastElementChild?.scrollTop || 0
                      history.pushState({ ...history.state, synbeatArchive: { organization, id: row.id, kind: row.kind } }, '')
                      select(row); setError('')
                    }}
                  >
                    <strong className="block text-sm font-medium text-foreground">{row.title}</strong>
                    <span className="mt-0.5 block text-xs text-muted-foreground">{kinds[row.kind]} · {row.workspace || tr('workspaceSpaceUnknown')} · {row.kind === 'private' || row.kind === 'history' ? tr('workspaceCreated') : tr('workspaceLastUpdated')} {new Date(row.ts).toLocaleString()}</span>
                  </button>
                ))}
              </InsetGroup>
            ) : !error && <EmptyCard description={tr('workspaceNoMatchingArchivedChats')} />}
            {(offset > 0 || rows.length > 50) && (
              <div className="flex gap-2">
                {offset > 0 && <Button variant="outline" size="sm" onClick={() => setOffset(offset - 50)}>{tr('uiPrevious')}</Button>}
                {rows.length > 50 && <Button variant="outline" size="sm" onClick={() => setOffset(offset + 50)}>{tr('uiNextArchivedRooms')}</Button>}
              </div>
            )}
          </div>
        )}
      </div>

      {entry && (
        <div className="space-y-4">
          <Button variant="ghost" size="sm" className="-ml-2 text-muted-foreground" disabled={saving} onClick={back}>
            <ArrowLeft className="size-3.5" />{tr('workspaceBackToArchive')}
          </Button>
          <InsetGroup padded>
            <div className="flex flex-wrap items-start justify-between gap-3">
              <header className="min-w-0 flex-1 space-y-1">
                <h3 className="m-0 text-base font-semibold text-foreground">{entry.title}</h3>
                <p className="m-0 text-xs text-muted-foreground">{kinds[entry.kind]} · {entry.workspace || tr('workspaceSpaceUnknown')} {tr('workspaceReadOnly2')}</p>
              </header>
              <div className="flex shrink-0 flex-wrap gap-2">
                {entry.can_restore && <Button size="sm" disabled={saving} onClick={() => setPending('restore')}>{tr('workspaceRestoreParentSpace')}</Button>}
                {(entry.can_restore || entry.kind === 'private') && (
                  <Button variant="outline" size="sm" className="border-destructive/25 text-destructive hover:bg-destructive/10 hover:text-destructive" disabled={saving} onClick={() => setPending('delete')}>{tr('uiDeleteWorkbenchSchedules')}{kinds[entry.kind]}</Button>
                )}
              </div>
            </div>
          </InsetGroup>

          <Dialog open={pending !== null} onOpenChange={open => { if (!open && !saving) setPending(null) }}>
            <DialogContent>
              <DialogHeader>
                <DialogTitle>{pending === 'restore' ? tr('workspaceRestoreSpace', { name: entry.workspace || '' }) : tr('archiveDeleteEntry', { kind: kinds[entry.kind], name: entry.title })}</DialogTitle>
                <DialogDescription>{pending === 'restore'
                  ? tr('workspaceTheSpaceAndItsRemainingGroupChats')
                  : entry.can_restore
                    ? (entry.history_count && entry.history_count > 0
                      ? tr('workspaceAllMembersWillLoseAccessToThis', { count: entry.history_count })
                      : tr('workspaceAllMembersWillLoseAccessToThis2'))
                    : tr('workspaceDeletingThisPrivateChatPermanentlyRemovesIt')}</DialogDescription>
              </DialogHeader>
              {error && <p role="alert" className="text-xs text-destructive">{error}</p>}
              <DialogFooter>
                <Button variant="outline" disabled={saving} onClick={() => setPending(null)}>{tr('uiCancel')}</Button>
                <Button variant={pending === 'restore' ? 'default' : 'destructive'} disabled={saving} onClick={() => void manage(entry, pending === 'restore')}>
                  {saving ? tr('workspaceProcessing2') : pending === 'restore' ? tr('uiRestoreWorkspace') : tr('uiConfirmDeletion')}
                </Button>
              </DialogFooter>
            </DialogContent>
          </Dialog>

          <ArchiveMessages key={entry.kind + entry.id} entry={entry} organization={organization} />
        </div>
      )}
    </section>
  )
}
