import { useMessages } from '../messages.i18n'
import { isTeamRuntime } from '@synbeat/types'
import { useEffect, useImperativeHandle, useRef, useState, type Ref, type ReactNode } from 'react'
import { Bot, LoaderCircle, MessageCircleMore, Pencil } from 'lucide-react'
import { api, type Agent, type Room } from '../api'
import {loadAgentTeamConfiguration,teamEditAuthority} from '../agentTeamMembership'
import { ContactRow } from './ContactRow'
import { Button } from './ui/button'
import { Checkbox } from './ui/checkbox'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from './ui/dialog'
import { Input } from './ui/input'
import { Label } from './ui/label'
import { NativeSelect } from './ui/native-select'
import { Textarea } from './ui/textarea'

export type AgentTeamsHandle = { create: () => void; edit: (room: Room) => void }

export function AgentTeams({ agents, rooms, onChanged, onOpen, onSelect, selectedId, createRef, renderAvatar, postgresHub }: { renderAvatar?: (room: Room) => ReactNode; onSelect?: (room: Room) => void; selectedId?: string; createRef: Ref<AgentTeamsHandle>; agents: Agent[]; rooms: Room[]; onChanged: () => Promise<void>; onOpen: (room: Room) => void; postgresHub?:boolean }) {
  const tr = useMessages()
  const [editing, setEditing] = useState<Room | 'new' | null>(null)
  const [form, setForm] = useState({ name: '', description: '', agent_ids: [] as string[], steward_agent_id: '' })
  const [busy, setBusy] = useState(false)
  const [loading,setLoading]=useState(false),[ready,setReady]=useState(false)
  const loadingRequest=useRef<AbortController|null>(null)
  useEffect(()=>()=>{loadingRequest.current?.abort()},[])
  const [error, setError] = useState('')
  const [confirmArchive, setConfirmArchive] = useState(false)
  const [authority,setAuthority]=useState<ReturnType<typeof teamEditAuthority>>({})
  const available = agents.filter((agent) => isTeamRuntime(agent.harnessKind))
  const teams = rooms.filter((room) => room.conversation_kind === 'agent_team')
  const open = async (room: Room | 'new') => {
    if(busy)return
    loadingRequest.current?.abort()
    const controller=new AbortController()
    loadingRequest.current=controller
    setEditing(room);setError('');setAuthority({});setReady(room==='new');setLoading(room!=='new')
    setForm(room==='new'?{name:'',description:'',agent_ids:[],steward_agent_id:''}
      :{name:room.name,description:room.description,agent_ids:[],steward_agent_id:room.steward_agent_id||''})
    if(room==='new')return
    try {
      const latest=await loadAgentTeamConfiguration(room.id,controller.signal)
      if(controller.signal.aborted)return
      setAuthority(latest.authority)
      setForm({name:latest.room.name,description:latest.room.description,agent_ids:latest.agentIds,steward_agent_id:latest.room.steward_agent_id||''})
      setEditing(latest.room);setReady(true)
    } catch (reason) { if(!controller.signal.aborted)setError(reason instanceof Error ? reason.message : tr('uiCouldNotLoadTeamSettings')) }
    finally {
      if(loadingRequest.current===controller){
        setLoading(false);loadingRequest.current=null
        controller.abort()
      }
    }
  }
  const close=()=>{if(busy)return;loadingRequest.current?.abort();loadingRequest.current=null;setLoading(false);setEditing(null);setConfirmArchive(false);setError('')}
  useImperativeHandle(createRef, () => ({ create: () => { void open('new') }, edit: (room) => { void open(room) } }))
  const save = async () => {
    if (busy || !ready || !editing) return
    setBusy(true); setError('')
    try {
      const body = { ...form, name: form.name.trim(), description: form.description.trim(),
        ...((editing==='new'?postgresHub:editing?.execution_capabilities?.cloud_tasks)?{authorize_agent_execution:true}:{}) }
      const room = editing === 'new' ? await api.createRoom({ ...body, conversation_kind: 'agent_team' }) : await api.updateAgentTeam((editing as Room).id, {...body,...authority})
      await onChanged()
      setEditing(null)
      const select = onSelect || onOpen
      select(room)
    } catch (reason) { setError(reason instanceof Error ? reason.message : tr('uiCouldNotSave')) }
    finally { setBusy(false) }
  }
  const archive = async () => {
    if (!editing || editing === 'new' || busy || !ready) return
    setBusy(true); setError('')
    try { await api.archiveRoom(editing.id,editing.version); await onChanged(); setConfirmArchive(false); setEditing(null) }
    catch (reason) { setError(reason instanceof Error ? reason.message : tr('uiCouldNotArchive')) }
    finally { setBusy(false) }
  }
  return <>
    {teams.map(room => {
      const selected=selectedId===room.id
      const avatar=renderAvatar?.(room)
      const openRoom=()=> (onSelect || onOpen)(room)
      if(onSelect)return <ContactRow key={room.id} name={room.name} avatar={avatar} selected={selected} onClick={openRoom} />
      return <div key={room.id} className={`mx-2 mt-1 flex items-center gap-1 rounded-[10px] p-2.5 ${selected ? 'bg-[var(--row-active)]' : 'hover:bg-[var(--row-hover)]'}`}>
        <button type="button" aria-current={selected?'page':undefined} className="flex min-w-0 flex-1 items-center gap-2.5 text-left" onClick={openRoom}>
          {avatar}<span className="min-w-0 flex-1"><b className="block truncate text-sm font-medium">{room.name}</b><small className="text-xs text-muted-foreground">{tr('uiCoordinatorAgentTeams')}{agents.find(agent => agent.id === room.steward_agent_id)?.name || tr('uiUnavailableChooseAnotherAgent')}</small></span>
        </button>
        {['owner','admin'].includes(room.my_role || '') && <Button variant="ghost" size="icon-sm" aria-label={`${tr('uiManageTeam')}${room.name}`} disabled={busy} onClick={()=>void open(room)}><Pencil /></Button>}
        <Button variant="ghost" size="icon-sm" aria-label={`${tr('uiOpenTeam')}${room.name}`} onClick={()=>onOpen(room)}><MessageCircleMore /></Button>
      </div>
    })}
    {error && !editing && <p role="alert" className="text-xs text-destructive">{error}</p>}
    {editing && <Dialog open onOpenChange={(value) => { if (!value) close() }}><DialogContent className="max-h-[85vh] max-w-[520px] overflow-y-auto"><DialogHeader><DialogTitle>{editing === 'new' ? tr('uiNewAgentTeam') : tr('uiEditAgentTeam')}</DialogTitle><DialogDescription>{tr('uiTheCoordinatorAssignsTasksAndSummarizesResults')}</DialogDescription></DialogHeader>
      {loading&&<div role="status" className="flex items-center gap-2 text-xs text-muted-foreground"><LoaderCircle className="size-4 animate-spin"/>{tr('uiLoadingTeamSettings')}</div>}
      <fieldset disabled={busy||!ready} aria-busy={loading} className="m-0 flex min-w-0 flex-col gap-4 border-0 p-0"><div className="flex flex-col gap-1.5"><Label htmlFor="agent-team-name">{tr('uiTeamName')}</Label><Input id="agent-team-name" value={form.name} maxLength={80} onChange={(event) => setForm({ ...form, name: event.target.value })} placeholder={tr('uiExampleResearchAndWriting')} /></div>
      <div className="flex flex-col gap-1.5"><Label htmlFor="agent-team-goal">{tr('uiTeamGoalsAndCollaborationRules')}</Label><Textarea id="agent-team-goal" value={form.description} maxLength={4000} onChange={(event) => setForm({ ...form, description: event.target.value })} placeholder={tr('uiDescribeTheTeamSPurposeResponsibilitiesAnd')} /></div>
      <div><Label>{tr('uiTeamMemberRange')}</Label><div className="mt-2 grid grid-cols-2 gap-2">{available.map((agent) => <label key={agent.id} className="flex cursor-pointer items-center gap-2 rounded-lg border border-border px-2.5 py-2 text-xs hover:bg-[var(--row-hover)]"><Checkbox checked={form.agent_ids.includes(agent.id)} disabled={!form.agent_ids.includes(agent.id) && form.agent_ids.length >= 8} onCheckedChange={(checked) => setForm((current) => ({ ...current, agent_ids: checked ? [...current.agent_ids, agent.id] : current.agent_ids.filter((id) => id !== agent.id), steward_agent_id: !checked && current.steward_agent_id === agent.id ? '' : current.steward_agent_id }))} /><Bot className="size-3.5 shrink-0 text-muted-foreground" /><span className="truncate">{agent.name}</span></label>)}</div></div>
      <div className="flex flex-col gap-1.5"><Label htmlFor="agent-team-steward">{tr('uiCoordinator')}</Label><NativeSelect id="agent-team-steward" className="w-full" value={form.steward_agent_id} onChange={(event) => setForm({ ...form, steward_agent_id: event.target.value })}><option value="">{tr('uiChooseFromSelectedMembers')}</option>{available.filter((agent) => form.agent_ids.includes(agent.id)).map((agent) => <option key={agent.id} value={agent.id}>{agent.name}</option>)}</NativeSelect><p className="m-0 text-xs text-muted-foreground">{tr('uiCoordinatingGivesNoExtraPermissionsEnableSkills')}</p></div>
      </fieldset>
      {error && <div role="alert" className="text-xs text-destructive">{error}{!ready&&<Button size="sm" variant="ghost" disabled={loading} onClick={()=>void open(editing)}>{tr('uiRetry')}</Button>}</div>}
      <DialogFooter>{editing !== 'new' && <Button variant="ghost" className="text-destructive hover:bg-destructive/10 hover:text-destructive" disabled={busy||!ready} onClick={() => setConfirmArchive(true)}>{tr('uiArchiveTeam')}</Button>}<Button variant="secondary" disabled={busy} onClick={close}>{tr('uiCancel')}</Button><Button disabled={busy || !ready || !form.name.trim() || form.agent_ids.length < 2 || !form.steward_agent_id} onClick={() => void save()}>{busy && <LoaderCircle className="animate-spin" />}{onSelect ? (editing === 'new' ? tr('uiCreate') : tr('uiSave')) : (editing === 'new' ? tr('uiCreateAndChat') : tr('uiSaveAndOpen'))}</Button></DialogFooter>
    </DialogContent></Dialog>}
    {confirmArchive && editing && editing !== 'new' && <Dialog open onOpenChange={(open) => { if (!busy) setConfirmArchive(open) }}><DialogContent className="max-w-[390px]"><DialogHeader><DialogTitle>{tr('uiArchiveTeamQuestion', {name: editing.name})}</DialogTitle><DialogDescription>{tr('uiTheTeamWillLeaveTheActiveListAgentTeamDetails')}</DialogDescription></DialogHeader>{error && <p role="alert" className="text-xs text-destructive">{error}</p>}<DialogFooter><Button variant="secondary" disabled={busy} onClick={() => setConfirmArchive(false)}>{tr('uiCancel')}</Button><Button variant="destructive" disabled={busy} onClick={() => void archive()}>{busy && <LoaderCircle className="size-4 animate-spin" />}{tr('uiArchiveTeam')}</Button></DialogFooter></DialogContent></Dialog>}
  </>
}
