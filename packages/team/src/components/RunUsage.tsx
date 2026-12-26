import { useMessages } from '../messages.i18n'
import { useEffect, useRef, useState } from 'react'
import { api, type RunUsage as Usage } from '../api'
import { completedRunUsage, rememberRunUsage } from '../runUsageCache'
import { shortTokens, tokenNumber } from '../usagePresentation'

export function RunUsage({ runId, running = false, enabled = true, inline = false }: { runId?: string | null; running?: boolean; enabled?: boolean; inline?: boolean }) {
  const tr = useMessages()
  const [usage, setUsage] = useState<Usage | null>(null), [error, setError] = useState(false), [loading, setLoading] = useState(false)
  const [revision, setRevision] = useState(0)
  const [expanded, setExpanded] = useState(false)
  const anchor = useRef<HTMLSpanElement>(null)
  const [visible, setVisible] = useState(false)
  useEffect(() => {
    if (!inline || !enabled || !anchor.current) return
    setVisible(false)
    if (typeof IntersectionObserver === 'undefined') { setVisible(true); return }
    const observer = new IntersectionObserver(entries => setVisible(entries.some(entry => entry.isIntersecting)))
    observer.observe(anchor.current)
    return () => observer.disconnect()
  }, [inline, enabled, runId])
  const shouldLoad = enabled && (inline ? visible : expanded)
  useEffect(() => {
    setUsage(null); setError(false)
    if (!runId || !shouldLoad) return
    // A finished run with complete accounting never reports again, so scrolling
    // back to its message must not read it a second time.
    const finished = running ? undefined : completedRunUsage(runId)
    let disposed = false, fetching = false
    const controller = new AbortController()
    if (finished) { setUsage(finished); return }
    setLoading(true)
    const load = async () => {
      if (fetching) return
      fetching = true
      try { const data = await api.runUsage(runId, controller.signal); if (!disposed) { setUsage(data); setError(false); if (!running) rememberRunUsage(runId, data) } }
      catch { if (!disposed) setError(true) }
      finally { fetching = false; if (!disposed) setLoading(false) }
    }
    void load(); const timer = running ? setInterval(() => void load(), 5000) : null
    return () => { disposed = true; controller.abort(); if (timer) clearInterval(timer) }
  }, [runId, running, shouldLoad, revision])
  if (!enabled) return null
  const known = usage && usage.reported + usage.partial > 0
  if (inline) {
    const label = error ? tr('workspaceUsageUnavailable') : loading ? tr('workspaceLoadingUsage') : known ? `${shortTokens(usage.total)} tokens${usage.unknown + usage.partial > 0 ? ' ' + tr('workspacePartial') : ''}` : running ? tr('workspaceAwaitingUsage') : tr('workspaceUsageUnreported')
    const detail = known ? tr('workspaceInputOutputNCacheReadsCacheWritesIncluded', { input: usage.input_reported ? tokenNumber(usage.input) : tr('workspaceUnreported'), output: usage.output_reported ? tokenNumber(usage.output) : tr('workspaceUnreported'), reads: usage.cache_read_reported ? tokenNumber(usage.cache_read) : tr('workspaceUnreported'), writes: usage.cache_write_reported ? tokenNumber(usage.cache_write) : tr('workspaceUnreported'), models: usage.models.join('、') }) : tr('workspaceNoReliableModelUsageDataYet')
    return <span ref={anchor} data-testid="run-token-usage" title={detail} className="tabular-nums">{error ? <button type="button" onClick={() => setRevision(value => value + 1)} title={tr('workspaceReloadUsage')}>{label}</button> : label}</span>
  }
  return <details onToggle={event => setExpanded(event.currentTarget.open)} data-testid="run-token-usage" className="mt-3 border-t border-border/50 pt-2 text-[11px] text-muted-foreground"><summary className="cursor-pointer leading-relaxed">{tr('workspaceTokenUsage')} {error ? tr('workspaceTemporarilyUnavailable') : loading ? tr('uiLoading') : known ? `${shortTokens(usage.total)}${usage.unknown + usage.partial > 0 ? tr('workspacePartiallyRecorded2') : ''}` : running ? tr('workspaceAwaitingModelReport') : tr('workspaceExpandDetails')}</summary><div className="mt-2 space-y-1.5 leading-relaxed">
    {known ? <><p className="tabular-nums">{tr('workspaceInput')} {usage.input_reported ? tokenNumber(usage.input) : tr('workspaceUnreported')} {tr('workspaceOutput')} {usage.output_reported ? tokenNumber(usage.output) : tr('workspaceUnreported')}</p><p className="tabular-nums">{tr('workspaceCacheReads')} {usage.cache_read_reported ? tokenNumber(usage.cache_read) : tr('workspaceUnreported')} {tr('workspaceCacheWrites2')} {usage.cache_write_reported ? tokenNumber(usage.cache_write) : tr('workspaceUnreported')}<span className="ml-1">{tr('workspaceIncludedInInput')}</span></p>{usage.models.length > 0 && <p className="break-words">{usage.models.join('、')}</p>}{usage.sources.includes('runtime') && <p>{tr('workspaceTheRuntimeReportsTotalsForThisRun')}</p>}{usage.unknown + usage.partial > 0 && <p>{tr('workspaceRemaining')} {usage.unknown + usage.partial} {tr('workspaceIncompleteRecordsFiguresReflectOnlyReportedUsage')}</p>}{usage.chain && usage.chain.records > usage.records && <p>{tr('workspaceTotalAcrossAllCollaborators')} {tokenNumber(usage.chain.total)} {tr('workspaceTokensIncludingRunsByOtherMembersThis')}</p>}</> : <p>{error ? tr('workspaceCouldNotLoadUsageReopenTheRun') : tr('workspaceNoReliableUsageDataMissingRecordsAre')}</p>}
    {error && <button type="button" className="underline underline-offset-2" onClick={() => setRevision(value => value + 1)}>{tr('workspaceRetryLoadingUsage')}</button>}
  </div></details>
}
