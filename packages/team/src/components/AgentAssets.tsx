import { useMessages } from '../messages.i18n'
import { useEffect, useRef, useState } from 'react'
import { Check, ChevronRight, FileText, Plus, Wrench } from 'lucide-react'
import { api, type AgentMemory, type AgentPortableSkillBinding, type CatalogCard } from '../api'
import { DeferredDetails } from './DeferredDetails'
import { MemoryEntries, memoryEntries } from './MemoryEntries'
import { AgentMemoryHistory } from './AgentMemoryHistory'
import { Button } from './ui/button'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from './ui/dialog'

const errorText = (error: unknown) => error instanceof Error ? error.message : String(error)

export function AgentAssets({ agentId, onChanged }: { agentId: string; onChanged(): void }) {
  const tr = useMessages()
  return <DeferredDetails summary={tr('uiAgentCapabilitiesAndMemory')}>
    <div className="pt-2">
      <AgentSkillsEditor key={'skills:'+agentId} agentId={agentId} onChanged={onChanged} />
      <AgentMemoryEditor key={'memory:'+agentId} agentId={agentId} onChanged={onChanged} />
    </div>
  </DeferredDetails>
}

function AgentMemoryEditor({ agentId, onChanged }: { agentId: string; onChanged(): void }) {
  const tr = useMessages()
  const [open, setOpen] = useState(false)
  const [memory, setMemory] = useState<AgentMemory>(), [content, setContent] = useState('')
  const [error, setError] = useState(''), [notice, setNotice] = useState(''), [busy, setBusy] = useState(false), [revision, setRevision] = useState(0)
  useEffect(() => {
    let disposed = false
    void api.agentMemory(agentId).then(value => { if (!disposed) { setMemory(value); setContent(value.content); setError('') } })
      .catch(reason => { if (!disposed) setError(errorText(reason)) })
    return () => { disposed = true }
  }, [agentId, revision])
  const save = async (version?: number) => {
    if (!memory || busy) return
    setBusy(true); setError(''); setNotice('')
    try {
      const next = version === undefined ? await api.updateAgentMemory(agentId, content, memory.version) : await api.restoreAgentMemory(agentId, version, memory.version)
      setMemory({...next, historySupported:memory.historySupported}); setContent(next.content); setNotice(version === undefined ? tr('uiMemorySaved') : tr('uiMemoryRestored')); onChanged()
    } catch (reason) { setError(errorText(reason)) }
    finally { setBusy(false) }
  }
  return <>
    <button type="button" data-testid="manage-agent-memory" className="mt-4 flex min-h-11 w-full items-center gap-2.5 border-t border-border py-3 text-left" onClick={() => setOpen(true)}>
      <FileText className="size-4 text-muted-foreground" /><span className="flex-1 text-xs font-medium">{tr('uiAgentMemory')}</span><span className="text-[10px] text-muted-foreground">{memory ? `${memoryEntries(memory.content).length}${tr('uiEntries')}` : error ? tr('uiCouldNotLoad') : tr('uiLoadingAgentMemoryEditor')}</span><ChevronRight className="size-3 text-muted-foreground" />
    </button>
    <Dialog open={open} onOpenChange={setOpen}><DialogContent className="flex max-h-[85dvh] flex-col gap-4 sm:max-w-[620px]">
      <DialogHeader><DialogTitle>{tr('uiAgentMemory')}</DialogTitle><DialogDescription>{tr('uiPreferencesCorrectionsAndLessonsSharedAcrossWorkspaces')}</DialogDescription></DialogHeader>
      <div className="min-h-0 space-y-3 overflow-y-auto pr-1 text-xs">
        {!memory && !error && <p className="text-muted-foreground">{tr('uiLoadingMemory')}</p>}
        {memory && <>
          <MemoryEntries value={content} onChange={setContent} disabled={busy} />
          <div className="flex items-center justify-between gap-2"><small className="text-[9px] text-muted-foreground">{content.length} {tr('uiCharacters')}</small><Button size="sm" disabled={busy || content === memory.content} onClick={() => void save()}><Check />{tr('uiSaveMemory')}</Button></div>
          {memory.historySupported && <AgentMemoryHistory key={memory.version} agentId={agentId} currentVersion={memory.version} disabled={busy || content !== memory.content} onRestore={version => void save(version)} />}
        </>}
        {error && <div role="alert" className="text-destructive">{error}<Button size="sm" variant="ghost" disabled={busy} onClick={() => setRevision(v => v + 1)}>{tr('uiReloadAgentMemoryEditor')}</Button></div>}
        {notice && <p role="status" className="text-muted-foreground">{notice}</p>}
      </div>
    </DialogContent></Dialog>
  </>
}

function AgentSkillsEditor({ agentId, onChanged }: { agentId: string; onChanged(): void }) {
  const tr = useMessages()
  const [bindings, setBindings] = useState<AgentPortableSkillBinding[]>([]), [loading, setLoading] = useState(true)
  const [adding, setAdding] = useState(false), [skills, setSkills] = useState<CatalogCard[]>([]), [next, setNext] = useState<number | null>(null)
  const [skillsLoaded, setSkillsLoaded] = useState(false), [skillsLoading, setSkillsLoading] = useState(false)
  const [busy, setBusy] = useState(false), [error, setError] = useState(''), [revision, setRevision] = useState(0)
  const mounted = useRef(true), fetching = useRef(false)
  useEffect(() => { mounted.current = true; return () => { mounted.current = false } }, [])
  useEffect(() => {
    let disposed = false
    void api.agentPortableSkills(agentId, true).then(value => { if (!disposed) { setBindings(value.items); setError('') } })
      .catch(reason => { if (!disposed) setError(errorText(reason)) }).finally(() => { if (!disposed) setLoading(false) })
    return () => { disposed = true }
  }, [agentId, revision])
  const loadSkills = async (offset = 0) => {
    if (fetching.current || !offset && skillsLoaded) return
    fetching.current = true; setSkillsLoading(true)
    try {
      const result = await api.catalogSkills(offset)
      if (mounted.current) { setSkills(current => offset ? [...current.filter(item => !result.items.some(row => row.id === item.id)), ...result.items] : result.items); setNext(result.next_offset ?? null); setSkillsLoaded(true) }
    } catch (reason) { if (mounted.current) setError(errorText(reason)) }
    finally { fetching.current = false; if (mounted.current) setSkillsLoading(false) }
  }
  const act = async (run: () => Promise<unknown>) => {
    if (busy) return
    setBusy(true); setError('')
    try { await run(); const value = await api.agentPortableSkills(agentId, true); if (mounted.current) { setBindings(value.items); onChanged() } }
    catch (reason) { if (mounted.current) setError(errorText(reason)) }
    finally { if (mounted.current) setBusy(false) }
  }
  const active = bindings.filter(binding => binding.enabled), bound = new Set(active.map(binding => binding.itemId))
  const available = skills.filter(skill => !bound.has(skill.id))
  return <div className="space-y-2 text-xs">
    <div className="flex min-h-8 items-center justify-between gap-2"><div className="flex items-center gap-[7px]"><h3 className="text-xs font-[630]">{tr('uiAgentSkills')}</h3><span className="grid size-[19px] place-items-center rounded-[6px] bg-accent text-[10px] text-muted-foreground">{active.length}</span></div>
      <button type="button" className="flex items-center gap-1 rounded-[7px] bg-secondary px-2 py-1.5 text-[10px] text-secondary-foreground" aria-expanded={adding} disabled={loading} onClick={() => { setAdding(!adding); if (!adding) void loadSkills() }}><Plus className="size-3" />{adding ? tr('uiHideAvailableSkills') : tr('uiAddSkill')}</button>
    </div>
    {loading ? <p className="text-muted-foreground">{tr('uiLoadingSkills')}</p> : <>
      {active.map(binding => <div key={binding.id} className="flex items-center gap-2 border-b border-border py-2">
        <Wrench className="size-4 shrink-0 text-muted-foreground" /><span className="min-w-0 flex-1"><strong className="block truncate text-xs font-medium">{binding.catalog_item?.name || binding.itemId}</strong><small className="text-muted-foreground">{binding.version}{binding.usable === false ? tr('uiAccessExpiredAddThisSkillAgain') : ''}</small></span>
        <Button size="sm" variant="ghost" disabled={busy} onClick={() => void act(() => api.detachAgentPortableSkill(agentId, binding.id, binding))}>{tr('uiRemove')}</Button>
      </div>)}
      {!active.length && <p className="py-2 text-muted-foreground">{tr('uiNoSkillsAddedYet')}</p>}
      {adding && <div className="space-y-1 border-t border-border pt-2">
        {skillsLoading && <p className="text-muted-foreground">{tr('uiLoadingAvailableSkills')}</p>}
        {skillsLoaded && !available.length && <p className="text-muted-foreground">{tr('uiNoOtherSkillsAvailable')}</p>}
        {available.map(skill => <button type="button" key={skill.id} disabled={busy} className="flex min-h-11 w-full items-center gap-2 rounded-md px-2 py-2 text-left hover:bg-secondary disabled:opacity-50" onClick={() => void act(() => api.attachAgentPortableSkill(agentId, skill.id, bindings.find(binding => binding.itemId === skill.id), skill.version_id))}>
          <Plus className="size-3.5 text-primary" /><span className="min-w-0 flex-1 truncate">{skill.name}</span><small className="text-muted-foreground">{skill.version}</small>
        </button>)}
        {next !== null && <Button size="sm" variant="ghost" disabled={skillsLoading} onClick={() => void loadSkills(next)}>{tr('uiLoadMoreSkills')}</Button>}
      </div>}
    </>}
    {error && <div role="alert" className="text-destructive">{error}<Button size="sm" variant="ghost" disabled={busy} onClick={() => { setRevision(v => v + 1); if (adding) void loadSkills() }}>{tr('uiRetry')}</Button></div>}
  </div>
}
