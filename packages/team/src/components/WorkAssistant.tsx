import { localText } from '../language'
import { useMessages } from '../messages.i18n'
import {isHubExecutionHarness} from '@synbeat/types'
import { useEffect, useRef, useState } from 'react'
import { Bot, LoaderCircle } from 'lucide-react'
import { api, downloadWorkspaceFile, submitTaskDelivery, type Agent, type AgentSession, type Room, type RoomAgentJob, type WorkAssistantDelegation, type WorkspaceFile } from '../api'
import { Button } from './ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from './ui/dialog'
import { NativeSelect } from './ui/native-select'
import { Textarea } from './ui/textarea'
import { DeliveryFiles, FileSelection } from './DeliveryFiles'

const errorMessage = (error: unknown) => error instanceof Error ? error.message : localText("Action failed. Try again.", "操作失败，请重试。")
export function WorkAssistantPicker({ workId, taskId, roomId, workspaceId, username, onOpen, onOpenTeam, nodeVersion }: {
  workId: string; taskId: string; roomId: string; workspaceId: string; username: string
  onOpen(session: AgentSession, prompt?: string): void
  onOpenTeam(link: WorkAssistantDelegation): Promise<void> | void
  nodeVersion?:number
}) {
  const tr = useMessages()
  const sql=nodeVersion!==undefined,requestId=useRef(''),requestKey=useRef('')
  const [open, setOpen] = useState(false), [busy, setBusy] = useState(false), [loading, setLoading] = useState(false), [error, setError] = useState('')
  const [agents, setAgents] = useState<Agent[]>([]), [agentId, setAgentId] = useState(''), [files, setFiles] = useState<WorkspaceFile[]>([]), [selected, setSelected] = useState<string[]>([])
  const [teams, setTeams] = useState<Room[]>([])
  const [previous, setPrevious] = useState<WorkAssistantDelegation[]>([])
  useEffect(() => {
    if (!open) return
    let disposed = false
    setLoading(true); setError(''); setSelected([]); requestId.current=crypto.randomUUID()
    const inputFiles=api.workspaceFiles(workspaceId).catch(error=>{
      if(!sql)throw error
      if(!disposed)setError(tr('workspaceGroupFilesAreUnavailableRetryLaterOr'))
      return {files:[] as WorkspaceFile[]}
    })
    void Promise.all([api.agents(), inputFiles, api.workAssistantDelegations(workId), api.rooms()]).then(([agentData, fileData, links, roomData]) => {
      if (disposed) return
      const mine = agentData.items.filter(agent => agent.createdBy === username && isHubExecutionHarness(agent.harnessKind))
      const ownedTeams = roomData.items.filter(room => room.conversation_kind === 'agent_team' && room.created_by === username && room.status === 'active')
      setTeams(ownedTeams); setAgents(mine); setAgentId(mine[0]?.id || (ownedTeams[0] ? `team:${ownedTeams[0].id}` : ''))
      setFiles(fileData.files.filter(file => !file.is_dir && (sql||file.path.startsWith('shared/'))))
      setPrevious(links.items.filter(link => link.task_id === taskId && (link.execution_kind === 'hub-team' || link.execution_kind === 'hub-private') && !link.submitted_at && link.active!==false))
    }).catch(error => { if (!disposed) setError(errorMessage(error)) }).finally(() => { if (!disposed) setLoading(false) })
    return () => { disposed = true }
  }, [open, workspaceId, workId, taskId, username, sql])
  const launch = async (existing?: WorkAssistantDelegation) => {
    setBusy(true); setError('')
    try {
      const key=JSON.stringify([taskId,nodeVersion,agentId,[...selected].sort()])
      if(key!==requestKey.current){requestKey.current=key;requestId.current=crypto.randomUUID()}
      const result = existing ? { delegation: existing, session: null, created: false } : await api.delegateWorkAssistant(workId, { task_id: taskId, room_id: roomId, agent_id: agentId.startsWith('team:') ? '' : agentId, ...(agentId.startsWith('team:') ? { team_id: agentId.slice(5) } : {}), execution_kind: agentId.startsWith('team:') ? 'hub-team' : 'hub-private', file_paths: selected,...(sql?{node_version:nodeVersion,request_id:requestId.current}:{}) })
      if (result.delegation.execution_kind === 'hub-team') { await onOpenTeam(result.delegation); setOpen(false); return }
      let session = result.session
      let created = result.created
      if (!session) session = (await api.sessions(result.delegation.agent_id)).items.find(item => item.id === result.delegation.session_id) || null
      if (!session || session.closed_at) throw new Error(tr('workspaceTheLinkedChatWasDeletedStartA'))
      onOpen(session, created ? result.delegation.prompt : undefined)
      setOpen(false)
    } catch (error) { setError(errorMessage(error)) } finally { setBusy(false) }
  }
  return <>
    <Button size="sm" variant="secondary" className="mt-3 w-full" data-testid="delegate-private-assistant" onClick={() => setOpen(true)}><Bot />{tr('workspaceDelegateToMyAssistant')}</Button>
    <Dialog open={open} onOpenChange={value => { if (!busy) setOpen(value) }}><DialogContent className="max-w-[460px]">
      <DialogHeader><DialogTitle>{tr('workspaceDelegateToMyAssistant')}</DialogTitle><DialogDescription>{tr('workspaceYouRemainResponsibleForThisWorkChoose')}</DialogDescription></DialogHeader>
      {loading ? <p className="text-xs text-muted-foreground">{tr('workspaceLoadingAssistantsAndFiles')}</p> : <>
        {previous.length > 0 && <div className="flex flex-col gap-1.5"><span className="text-xs text-muted-foreground">{tr('workspaceContinueExistingTask')}</span>{previous.map(link => <Button key={link.id} data-testid="resume-private-assistant" variant="outline" size="sm" disabled={busy} onClick={() => void launch(link)}>{link.team_name || agents.find(agent => agent.id === link.agent_id)?.name || tr('workspacePrivateAssistant')} · {new Date(link.created_at).toLocaleString()}</Button>)}</div>}
        <label className="flex flex-col gap-2 text-xs">{tr('workspaceMyAssistants')}<NativeSelect aria-label={tr('workspacePrivateAgent')} value={agentId} onChange={event => setAgentId(event.target.value)}>{agents.map(agent => <option key={agent.id} value={agent.id}>{agent.name}</option>)}{teams.map(team => <option key={team.id} value={`team:${team.id}`}>{tr('workspaceTeam')} {team.name}</option>)}</NativeSelect></label>
        {!agents.length && !teams.length && <p className="text-xs text-muted-foreground">{tr('workspaceCreateYourOwnAssistantUnderAgentsFirst')}</p>}
        <div className="flex flex-col gap-2 text-xs"><span>{tr('workspaceGroupMaterialsForTheAssistantOptionalIncluding')}</span><FileSelection label={tr('workspaceGroupMaterialsForTheAssistant')} files={files.map(file => ({ key: file.path, label: sql?file.path:file.path.slice(7) }))} selected={selected} onChange={setSelected} disabled={busy} /></div>
        {sql&&<p className="text-xs text-muted-foreground">{tr('workspaceTheAssistantGetsReadOnlyCopiesOf')}</p>}
      </>}
      {error && <p role="alert" className="text-xs text-destructive">{error}</p>}
      <DialogFooter><Button variant="secondary" disabled={busy} onClick={() => setOpen(false)}>{tr('uiCancel')}</Button><Button data-testid="confirm-private-assistant" disabled={busy || loading || !agentId} onClick={() => void launch()}>{busy && <LoaderCircle className="animate-spin" />}{tr('workspaceStartTask')}</Button></DialogFooter>
    </DialogContent></Dialog>
  </>
}

interface DeliveryFile { key: string; path: string; workspaceId: string; label: string; sessionId?: string | null }
export function WorkAssistantBanner({ session, running, onReturn }: { session: AgentSession; running: boolean; onReturn(link: WorkAssistantDelegation): void }) {
  const loadFiles = async (): Promise<DeliveryFile[]> => (await api.workspaceFiles(session.workspace_id!, session.id)).files.filter(file => !file.is_dir).map(file => ({ key: file.path, path: file.path, workspaceId: session.workspace_id!, sessionId: session.id, label: file.path })).filter(file => !file.path.startsWith('inputs/'))
  return <WorkAssistantDelivery link={session.work_delegation!} running={running} onReturn={onReturn} loadFiles={loadFiles} />
}

function WorkAssistantDelivery({ link, running, onReturn, loadFiles }: { link: WorkAssistantDelegation; running: boolean; onReturn(link: WorkAssistantDelegation): void; loadFiles(): Promise<DeliveryFile[]> }) {
  const tr = useMessages()
  const sql=link.storage_backend==='postgres'
  const [active,setActive]=useState(link.active!==false),[form,setForm]=useState<Record<string,string>>({})
  useEffect(()=>setActive(link.active!==false),[link.id,link.active])
  const [open, setOpen] = useState(false), [busy, setBusy] = useState(false), [error, setError] = useState(''), [submitted, setSubmitted] = useState(Boolean(link.submitted_at))
  const [note, setNote] = useState(''), [files, setFiles] = useState<DeliveryFile[]>([]), [selected, setSelected] = useState<string[]>([]), [upload, setUpload] = useState<File[]>([])
  useEffect(() => { setSubmitted(Boolean(link.submitted_at)); setOpen(false); setError(''); setNote(''); setSelected([]); setUpload([]) }, [link.id, link.submitted_at])
  useEffect(() => {
    let disposed = false
    void api.workAssistantDelegation(link.work_item_id, link.id).then(current => { if (!disposed) {setSubmitted(Boolean(current.submitted_at));setActive(current.active!==false)} }).catch(() => undefined)
    return () => { disposed = true }
  }, [link.work_item_id, link.id])
  const prepare = async () => {
    setError(''); setSelected([]); setUpload([]); setForm({}); setOpen(true); setBusy(true)
    try {
      const [current, candidates] = await Promise.all([api.workAssistantDelegation(link.work_item_id, link.id), loadFiles()])
      setSubmitted(Boolean(current.submitted_at)); setActive(current.active!==false); setFiles(candidates)
      if(current.active===false&&!current.submitted_at)throw new Error(tr('workspaceTheOriginalWorkChangedThisChatCan'))
    } catch (error) { setError(errorMessage(error)) } finally { setBusy(false) }
  }
  const submit = async () => {
    setBusy(true); setError('')
    try {
      if(sql){await api.deliverWorkAssistant(link.work_item_id,link.id,{message:note,form_data:form,file_paths:selected},upload);setSubmitted(true);setOpen(false);onReturn(link);return}
      const deliveryFiles = [...upload]
      for (const key of selected) {
        const candidate = files.find(file => file.key === key)
        if (!candidate) throw new Error(tr('workspaceSelectValidDeliverables'))
        const blob = await downloadWorkspaceFile(candidate.workspaceId, candidate.path, candidate.sessionId)
        deliveryFiles.push(new File([blob], candidate.path, { type: blob.type }))
      }
      const result = await submitTaskDelivery(link.task_id, { message: note, files: deliveryFiles, delegationId: link.id })
      if (result.publication_errors?.length) setError(tr('workspaceDeliverablesSubmittedRetrySyncingOutstandingGroupFiles'))
      setSubmitted(true); setOpen(false); onReturn(link)
    } catch (error) { setError(errorMessage(error)) } finally { setBusy(false) }
  }
  return <>
    <div data-testid="private-work-source" className="flex shrink-0 flex-wrap items-center gap-2 border-b border-border bg-primary/5 px-5 py-2 text-xs"><span className="min-w-0 flex-1 truncate">{tr('workspaceFrom')} {link.room_name} · {link.title}</span><Button variant="ghost" size="sm" onClick={() => onReturn(link)}>{tr('workspaceBackToOriginalWork')}</Button><Button size="sm" disabled={running || submitted || !active} onClick={() => void prepare()}>{submitted ? tr('workspaceDeliverablesSubmitted') : !active?tr('workspaceOriginalWorkChanged'):tr('workspaceSubmitDeliverables')}</Button></div>
    {!open && error && <p role="alert" className="px-5 py-2 text-xs text-destructive">{error}</p>}
    <Dialog open={open} onOpenChange={value => { if (!busy) setOpen(value) }}><DialogContent className="max-w-[460px]">
      <DialogHeader><DialogTitle>{tr('workspaceSubmitDeliverablesTo', { name: link.title })}</DialogTitle><DialogDescription>{tr('workspaceOnlyYourDescriptionAndSelectedFilesAre')}</DialogDescription></DialogHeader>
      <Textarea aria-label={tr('workspaceDeliveryNotes')} value={note} onChange={event => setNote(event.target.value)} placeholder={tr('workspaceResultsConclusionsOrOtherDetails')} rows={5} />
      {sql&&(link.form_schema??[]).map(field=><label key={field.key} className="block space-y-1 text-sm"><span>{field.label??field.key}{field.required?' *':''}</span>
        {field.type==='select'?<NativeSelect value={form[field.key]??''} disabled={busy} onChange={e=>setForm({...form,[field.key]:e.target.value})}><option value="">{tr('workspaceChooseAnOption')}</option>{field.options?.map(v=><option key={v} value={v}>{v}</option>)}</NativeSelect>:<Textarea aria-label={field.label??field.key} maxLength={2000} value={form[field.key]??''} disabled={busy} onChange={e=>setForm({...form,[field.key]:e.target.value})}/>}</label>)}
        <div className="space-y-2 text-xs"><span>{tr('workspaceAssistantFilesSelectMultipleFilesOrEntire')}</span><FileSelection label={tr('workspaceAssistantDeliverables')} files={files} selected={selected} onChange={setSelected} disabled={busy} /></div>
        <div className="space-y-2 text-xs"><span>{tr('workspaceYouCanAlsoChooseFilesOrFolders')}</span><DeliveryFiles files={upload} onChange={setUpload} disabled={busy} /></div>
      {error && <p role="alert" className="text-xs text-destructive">{error}</p>}
      <DialogFooter><Button variant="secondary" disabled={busy} onClick={() => setOpen(false)}>{tr('uiCancel')}</Button><Button data-testid="submit-assistant-result" disabled={busy || submitted || !active || (!note.trim() && !selected.length && !upload.length)} onClick={() => void submit()}>{busy && <LoaderCircle className="animate-spin" />}{tr('uiSubmitResults')}</Button></DialogFooter>
    </DialogContent></Dialog>
  </>
}

export function TeamWorkAssistantBanner({ room, jobs, selected, onSelect, onReturn }: { room: Room; jobs: RoomAgentJob[]; selected: WorkAssistantDelegation | null | undefined; onSelect(link: WorkAssistantDelegation | null): void; onReturn(link: WorkAssistantDelegation): void }) {
  const tr = useMessages()
  const [links, setLinks] = useState<WorkAssistantDelegation[]>([]), [error, setError] = useState('')
  const running = jobs.filter(job => ['queued', 'retry_wait', 'running', 'cancel_requested'].includes(job.status) && job.work_delegation_id).map(job => job.work_delegation_id!)
  const refreshMs = running.length ? 2500 : 15000
  const latest = useRef({ selected, onSelect }); latest.current = { selected, onSelect }
  useEffect(() => {
    let disposed = false, fetching = false
    const load = async () => {
      if (disposed || fetching || document.visibilityState !== 'visible') return
      fetching = true
      try {
        const delegations = await api.teamWorkDelegations(room.id)
        if (disposed) return
        setLinks(delegations.items); setError('')
        const { selected, onSelect } = latest.current
        if (selected === undefined) onSelect(delegations.items.find(link => !link.submitted_at) || null)
        else if (selected) { const current = delegations.items.find(link => link.id === selected.id); if (current && (current.submitted_at !== selected.submitted_at||current.active!==selected.active)) onSelect(current) }
      } catch (error) { if (!disposed) setError(errorMessage(error)) }
      finally { fetching = false }
    }
    void load(); const timer = setInterval(() => void load(), refreshMs)
    return () => { disposed = true; clearInterval(timer) }
  }, [room.id, refreshMs])
  const loadFiles = async (): Promise<DeliveryFile[]> => {
    const tree = await api.workspaceFiles(room.workspace_id)
    const files: DeliveryFile[] = tree.files.filter(file => !file.is_dir && file.path.startsWith('shared/') && !file.path.startsWith('shared/inputs/')).map(file => ({ key: room.execution_capabilities?.assistant_delegations?.team===true?file.path:`hub:${file.path}`, path: file.path, workspaceId: room.workspace_id, label: file.path.slice(7) }))
    if (window.synbeatDesktop&&room.execution_capabilities?.assistant_delegations?.team!==true) {
      const members = await api.roomMembers(room.id)
      const local = await Promise.allSettled(members.items.filter(member => member.subject_type === 'agent').map(async member => ({ state: await api.desktopGroupFiles(room.id, member.subject_id), name: member.agent?.name || tr('uiTeamMembers'), id: member.subject_id })))
      for (const result of local) if (result.status === 'fulfilled') for (const file of result.value.state.files.filter(file => !file.is_dir && !file.path.startsWith('inputs/'))) files.push({ key: `local:${result.value.id}:${file.path}`, path: file.path, workspaceId: result.value.state.workspace_id, label: tr('workspaceLocal2', { name: result.value.name, path: file.path }) })
    }
    return files
  }
  if (!links.length && !selected) return error ? <p role="status" className="px-5 text-xs text-muted-foreground">{error}</p> : null
  return <div data-testid="team-work-assistant" className="shrink-0">
    <label className="flex items-center gap-2 border-b border-border px-5 py-2 text-xs"><span>{tr('workspaceCurrentItem')}</span><NativeSelect aria-label={tr('workspaceCurrentTeamItem')} title={tr('workspaceFutureMessagesAndDeliverablesWillBeLinked')} value={selected?.id || ''} onChange={event => onSelect(links.find(link => link.id === event.target.value) || null)}><option value="">{tr('workspaceGeneralTeamChat')}</option>{(selected && !links.some(link => link.id === selected.id) ? [selected, ...links] : links).map(link => <option key={link.id} value={link.id}>{link.title}{link.submitted_at ? ' ' + tr('workspaceSubmitted') : ''}</option>)}</NativeSelect></label>
    {selected && <WorkAssistantDelivery key={selected.id} link={selected} running={running.includes(selected.id)} onReturn={onReturn} loadFiles={loadFiles} />}
  </div>
}
