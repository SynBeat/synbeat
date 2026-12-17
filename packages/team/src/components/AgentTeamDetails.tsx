import { currentLanguage } from '../language'
import { useMessages } from '../messages.i18n'
import { isTeamRuntime } from '@synbeat/types'
import { useEffect, useRef, useState } from 'react'
import { Archive, Bot, LoaderCircle, MessageCircleMore, Pencil, Plus, Users } from 'lucide-react'
import { avatarImage } from '../avatarAssets'
import { api, type Agent, type Room, type RoomMember } from '../api'
import { loadAgentTeamConfiguration, teamEditAuthority } from '../agentTeamMembership'
import { isActiveRoomCloudTask } from '../roomExecutionAuthority'
import { createSerialPoll } from '../serialPoll'
import { cn } from '../lib/utils'
import { AgentTeamMemberPicker, useAgentTeamMembership } from './AgentTeamMemberPicker'
import { RoomAgentExecutionSettings } from './RoomAgentExecutionSettings'
import { Alert, AlertDescription, AlertIcon } from './ui/alert'
import { Button } from './ui/button'
import { Checkbox } from './ui/checkbox'
import { DangerZone, DetailHeader, DetailPage, EmptyCard, InsetGroup, PropertyRow, Section } from './ui/detail-primitives'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from './ui/dialog'
import { Input } from './ui/input'
import { Label } from './ui/label'
import { NativeSelect } from './ui/native-select'
import { Textarea } from './ui/textarea'

export function AgentTeamDetails({ room, agents, taskBackend, onChat, onChanged, onRemoved }: {
  room: Room; agents: Agent[]; onChat: () => void
  taskBackend: 'cloud' | 'legacy' | 'unavailable'
  onChanged: () => Promise<void>; onRemoved: () => void
}) {
  const tr = useMessages()
  const [members, setMembers] = useState<RoomMember[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [removing, setRemoving] = useState(false)
  const [busy, setBusy] = useState(false)
  const [revision, setRevision] = useState(0)
  const [addingMember, setAddingMember] = useState(false)
  const [teamRunning, setTeamRunning] = useState(false)
  const [selection, setSelection] = useState<{ id: string; name: string } | null>(null)

  const [editing, setEditing] = useState(false)
  const [editLoading, setEditLoading] = useState(false)
  const [editReady, setEditReady] = useState(false)
  const [editSaving, setEditSaving] = useState(false)
  const [editError, setEditError] = useState('')
  const [editAuthority, setEditAuthority] = useState<ReturnType<typeof teamEditAuthority>>({})
  const [editForm, setEditForm] = useState({ name: room.name, description: room.description, agent_ids: [] as string[], steward_agent_id: room.steward_agent_id || '' })
  const editRequest = useRef<AbortController | null>(null)

  const membership = useAgentTeamMembership(room, async () => { await onChanged(); setRevision(value => value + 1) })
  const canManage = ['owner', 'admin'].includes(room.my_role || '')
  const available = agents.filter((agent) => isTeamRuntime(agent.harnessKind))

  useEffect(() => () => { editRequest.current?.abort() }, [])

  useEffect(() => {
    let current = true
    setLoading(true); setError('')
    setTeamRunning(false)
    const controller = new AbortController()
    const poll = createSerialPoll(async () => {
      if (taskBackend === 'unavailable') return
      const running = taskBackend === 'cloud'
        ? (await api.roomCloudTasks(room.id, controller.signal)).items.some(isActiveRoomCloudTask)
        : (await api.roomActiveJobs(room.id, controller.signal)).items.some(job => ['queued', 'running', 'retry_wait', 'cancel_requested'].includes(job.status))
      if (current) setTeamRunning(running)
    }, 5000, () => document.visibilityState === 'visible')
    void poll.refresh().catch(() => undefined)
    api.roomMembers(room.id, controller.signal).then(result => {
      if (current) setMembers(result.items.filter(member => member.subject_type === 'agent'))
    }).catch(reason => { if (current) setError(reason instanceof Error ? reason.message : tr('uiCouldNotLoadTeamMembers')) })
      .finally(() => { if (current) setLoading(false) })
    const resume = () => { if (document.visibilityState === 'visible') void poll.refresh().catch(() => undefined) }
    document.addEventListener('visibilitychange', resume)
    return () => { current = false; poll.stop(); controller.abort(); document.removeEventListener('visibilitychange', resume) }
  }, [room.id, room.updated_at, revision, taskBackend])

  const startEdit = async () => {
    if (editSaving || teamRunning || membership.busy) return
    editRequest.current?.abort()
    const controller = new AbortController()
    editRequest.current = controller
    setEditing(true); setEditError(''); setEditAuthority({}); setEditReady(false); setEditLoading(true)
    setEditForm({ name: room.name, description: room.description, agent_ids: members.map(m => m.subject_id), steward_agent_id: room.steward_agent_id || '' })
    try {
      const latest = await loadAgentTeamConfiguration(room.id, controller.signal)
      if (controller.signal.aborted) return
      setEditAuthority(latest.authority)
      setEditForm({ name: latest.room.name, description: latest.room.description, agent_ids: latest.agentIds, steward_agent_id: latest.room.steward_agent_id || '' })
      setEditReady(true)
    } catch (reason) {
      if (!controller.signal.aborted) setEditError(reason instanceof Error ? reason.message : tr('uiCouldNotLoadTeamSettings'))
    } finally {
      if (editRequest.current === controller) {
        setEditLoading(false); editRequest.current = null
        controller.abort()
      }
    }
  }

  const cancelEdit = () => {
    if (editSaving) return
    editRequest.current?.abort(); editRequest.current = null
    setEditLoading(false); setEditing(false); setEditError('')
  }

  const saveEdit = async () => {
    if (editSaving || !editReady) return
    setEditSaving(true); setEditError('')
    try {
      await api.updateAgentTeam(room.id, {
        ...editForm,
        name: editForm.name.trim(),
        description: editForm.description.trim(),
        ...(room.execution_capabilities?.cloud_tasks ? { authorize_agent_execution: true } : {}),
        ...editAuthority,
      })
      await onChanged()
      setRevision(value => value + 1)
      setEditing(false)
    } catch (reason) {
      setEditError(reason instanceof Error ? reason.message : tr('uiCouldNotSave'))
    } finally {
      setEditSaving(false)
    }
  }

  const remove = async () => {
    if (busy) return
    setBusy(true); setError('')
    try { await api.archiveRoom(room.id, room.version); await onChanged(); onRemoved() }
    catch (reason) { setError(reason instanceof Error ? reason.message : tr('uiCouldNotArchive')) }
    finally { setBusy(false) }
  }

  const steward = members.find(member => member.subject_id === room.steward_agent_id)?.agent || agents.find(agent => agent.id === room.steward_agent_id)

  return (
    <section data-testid="agent-team-details" className="flex min-w-0 flex-1 flex-col overflow-hidden bg-detail-canvas">
      <DetailHeader
        leading={
          <span className="grid size-10 shrink-0 place-items-center rounded-xl bg-secondary text-foreground/80">
            <Users className="size-5" />
          </span>
        }
        title={editing ? (editForm.name.trim() || room.name) : room.name}
        subtitle={editing ? tr('uiEditingTeamInformationAndAssignments') : `${tr('uiAgentTeam')}${!loading && !error ? ` · ${members.length}${tr('uiMembers')}` : ''}`}
        actions={editing ? (
          <>
            <Button variant="outline" size="sm" disabled={editSaving} onClick={cancelEdit}>{tr('uiCancel')}</Button>
            <Button size="sm" disabled={editSaving || !editReady || !editForm.name.trim() || editForm.agent_ids.length < 2 || !editForm.steward_agent_id} onClick={() => void saveEdit()}>
              {editSaving && <LoaderCircle className="spin" />}
              {tr('uiSave')}
            </Button>
          </>
        ) : (
          <>
            {canManage && (
              <Button variant="outline" size="sm" disabled={teamRunning || membership.busy} onClick={() => void startEdit()}>
                <Pencil className="size-3.5" />{tr('uiEdit')}
              </Button>
            )}
            <Button size="sm" onClick={onChat}>
              <MessageCircleMore />{tr('uiMessage')}
            </Button>
          </>
        )}
      />

      <div className="min-h-0 flex-1 overflow-y-auto">
        <DetailPage>
          {editing ? (
            <>
              {editLoading && (
                <InsetGroup padded>
                  <div role="status" className="flex items-center gap-2 text-xs text-muted-foreground">
                    <LoaderCircle className="size-4 animate-spin" />{tr('uiLoadingTeamSettings')}
                  </div>
                </InsetGroup>
              )}
              {editError && (
                <Alert variant="destructive">
                  <AlertIcon variant="destructive" />
                  <AlertDescription className="flex items-center justify-between gap-2 text-xs">
                    <span>{editError}</span>
                    {!editReady && <Button size="sm" variant="ghost" disabled={editLoading} onClick={() => void startEdit()}>{tr('uiRetry')}</Button>}
                  </AlertDescription>
                </Alert>
              )}
              <fieldset disabled={editSaving || !editReady} aria-busy={editLoading} className="min-w-0 space-y-7 border-0 p-0">
                <Section title={tr('uiTeamInformation')}>
                  <InsetGroup>
                    <div className="space-y-4 px-4 py-4">
                      <div className="flex flex-col gap-1.5">
                        <Label htmlFor="agent-team-name">{tr('uiTeamName')}</Label>
                        <Input id="agent-team-name" value={editForm.name} maxLength={80} onChange={(event) => setEditForm({ ...editForm, name: event.target.value })} placeholder={tr('uiExampleResearchAndWriting')} />
                      </div>
                      <div className="flex flex-col gap-1.5">
                        <Label htmlFor="agent-team-goal">{tr('uiTeamGoalsAndCollaborationRules')}</Label>
                        <Textarea id="agent-team-goal" className="min-h-[120px] leading-relaxed" value={editForm.description} maxLength={4000} onChange={(event) => setEditForm({ ...editForm, description: event.target.value })} placeholder={tr('uiDescribeTheTeamSPurposeResponsibilitiesAnd')} />
                      </div>
                    </div>
                  </InsetGroup>
                </Section>

                <Section title={tr('uiTeamMemberRange')} description={tr('uiTheCoordinatorAssignsTasksAndSummarizesResults')}>
                  <InsetGroup>
                    <div className="grid grid-cols-1 gap-2 p-4 sm:grid-cols-2">
                      {available.map((agent) => {
                        const checked = editForm.agent_ids.includes(agent.id)
                        return (
                          <label key={agent.id} className={cn('flex cursor-pointer items-center gap-2.5 rounded-lg border px-3 py-2.5 text-sm transition-colors', checked ? 'border-foreground/25 bg-[var(--row-active)]' : 'border-border bg-card hover:bg-[var(--row-hover)]')}>
                            <Checkbox checked={checked} disabled={!checked && editForm.agent_ids.length >= 8} onCheckedChange={(next) => setEditForm((current) => ({ ...current, agent_ids: next ? [...current.agent_ids, agent.id] : current.agent_ids.filter((id) => id !== agent.id), steward_agent_id: !next && current.steward_agent_id === agent.id ? '' : current.steward_agent_id }))} />
                            <Bot className="size-4 shrink-0 text-muted-foreground" />
                            <span className="truncate font-medium">{agent.name}</span>
                          </label>
                        )
                      })}
                    </div>
                    <div className="space-y-1.5 px-4 py-4">
                      <Label htmlFor="agent-team-steward">{tr('uiCoordinator')}</Label>
                      <NativeSelect id="agent-team-steward" className="w-full" value={editForm.steward_agent_id} onChange={(event) => setEditForm({ ...editForm, steward_agent_id: event.target.value })}>
                        <option value="">{tr('uiChooseFromSelectedMembers')}</option>
                        {available.filter((agent) => editForm.agent_ids.includes(agent.id)).map((agent) => <option key={agent.id} value={agent.id}>{agent.name}</option>)}
                      </NativeSelect>
                      <p className="m-0 pt-1 text-xs text-muted-foreground">{tr('uiCoordinatingGivesNoExtraPermissionsEnableSkills')}</p>
                    </div>
                  </InsetGroup>
                </Section>
              </fieldset>

              <div className="pointer-events-none select-none opacity-50" aria-disabled="true">
                <Section title={tr('uiTeamProfile')}>
                  <InsetGroup as="dl">
                    <PropertyRow label={tr('uiCoordinator')} value={steward?.name || (loading ? tr('uiLoadingAgentDrawer') : tr('uiUnavailableChooseAnotherAgent'))} />
                    <PropertyRow label={tr('uiCreatedBy')} value={room.created_by || '—'} />
                    <PropertyRow label={tr('uiCreated')} value={room.created_at ? new Date(room.created_at).toLocaleDateString(currentLanguage()) : '—'} />
                  </InsetGroup>
                </Section>
              </div>
            </>
          ) : (
            <>
              <Section title={tr('uiTeamGoalsAndCollaborationRules')}>
                <InsetGroup padded>
                  <p className={cn('m-0 whitespace-pre-wrap break-words text-sm leading-relaxed', room.description ? 'text-foreground' : 'text-muted-foreground')}>
                    {room.description || tr('uiNoTeamGoalsOrRulesYet')}
                  </p>
                </InsetGroup>
              </Section>

              <Section
                title={`${tr('uiTeamMembers')}${!loading && !error ? ` · ${members.length}` : ''}`}
                description={teamRunning ? tr('uiWaitForTheTeamToFinishOrAgentTeamDetails') : undefined}
                action={canManage && (
                  <Button variant="outline" size="sm" aria-label={tr('uiAddTeamMembers')} disabled={loading || Boolean(error) || teamRunning || membership.busy || members.length >= 8} onClick={() => setAddingMember(true)}>
                    <Plus className="size-3.5" />{tr('uiAdd')}
                  </Button>
                )}
              >
                {membership.error && (
                  <Alert variant="destructive">
                    <AlertIcon variant="destructive" />
                    <AlertDescription className="text-xs">{membership.error}</AlertDescription>
                  </Alert>
                )}
                {loading ? (
                  <InsetGroup padded>
                    <div className="flex items-center gap-2 py-2 text-xs text-muted-foreground">
                      <LoaderCircle className="size-4 animate-spin" />{tr('uiLoadingMembers')}
                    </div>
                  </InsetGroup>
                ) : error ? (
                  <Alert variant="destructive">
                    <AlertIcon variant="destructive" />
                    <AlertDescription className="flex items-center justify-between gap-2 text-xs">
                      <span>{error}</span>
                      <Button variant="ghost" size="sm" onClick={() => setRevision(value => value + 1)}>{tr('uiRetry')}</Button>
                    </AlertDescription>
                  </Alert>
                ) : members.length ? (
                  <InsetGroup>
                    {members.map(member => {
                      const agent = agents.find(item => item.id === member.subject_id) || member.agent
                      return (
                        <div key={member.subject_id} className="flex items-center gap-3 px-4 py-3">
                          <img src={avatarImage('agent', member.subject_id, agent?.avatarDataUrl, agent?.avatarAsset)} alt="" className="size-9 shrink-0 rounded-[10px] object-cover" />
                          <button type="button" disabled={taskBackend !== 'cloud'} className="min-w-0 flex-1 text-left disabled:cursor-default" onClick={() => setSelection({ id: member.subject_id, name: agent?.name || member.subject_id })}>
                            <strong className="block truncate text-sm font-medium text-foreground">{agent?.name || tr('uiUnavailableAgent')}</strong>
                            <span className="mt-0.5 block truncate text-xs text-muted-foreground">{agent?.harnessKind || 'Agent'}{agent?.llmModel ? ` · ${agent.llmModel}` : ''}</span>
                          </button>
                          {member.subject_id === room.steward_agent_id ? (
                            <span className="shrink-0 rounded-md bg-secondary px-2 py-0.5 text-[11px] font-medium text-foreground/80">{tr('uiCoordinator')}</span>
                          ) : canManage && (
                            <Button variant="ghost" size="sm" className="text-muted-foreground hover:bg-destructive/10 hover:text-destructive" aria-label={`${tr('uiRemoveFromTeamAgentTeamDetails')}${agent?.name || member.subject_id}`} title={members.length <= 2 ? tr('uiKeepAtLeast2AgentsOnThe') : undefined} disabled={teamRunning || membership.busy || members.length <= 2} onClick={() => void membership.change(member.subject_id, 'remove')}>{tr('uiRemove')}</Button>
                          )}
                        </div>
                      )
                    })}
                  </InsetGroup>
                ) : (
                  <EmptyCard description={tr('uiNoAgentsOnThisTeamYet')} />
                )}
              </Section>

              <Section title={tr('uiTeamProfile')}>
                <InsetGroup as="dl">
                  <PropertyRow label={tr('uiCoordinator')} value={steward?.name || (loading ? tr('uiLoadingAgentDrawer') : tr('uiUnavailableChooseAnotherAgent'))} />
                  <PropertyRow label={tr('uiCreatedBy')} value={room.created_by || '—'} />
                  <PropertyRow label={tr('uiCreated')} value={room.created_at ? new Date(room.created_at).toLocaleDateString(currentLanguage()) : '—'} />
                </InsetGroup>
              </Section>

              {canManage && (
                <DangerZone items={[{ label: tr('uiArchiveTeam'), description: tr('uiTheTeamWillLeaveTheActiveList'), actionLabel: tr('uiArchiveTeam'), ariaLabel: `${tr('uiArchive')}${room.name}`, icon: <Archive className="size-3.5" />, onAction: () => setRemoving(true) }]} />
              )}
            </>
          )}
        </DetailPage>
      </div>

      <AgentTeamMemberPicker open={addingMember} onOpenChange={setAddingMember} agents={agents} memberIds={members.map(member => member.subject_id)} busy={membership.busy} disabled={teamRunning} error={membership.error} cloud={taskBackend === 'cloud'} onAdd={(id, authorize) => membership.change(id, 'add', authorize)} />
      {selection && (
        <Dialog open onOpenChange={open => { if (!open) setSelection(null) }}>
          <DialogContent className="max-w-[390px]">
            <DialogHeader><DialogTitle>{selection.name}</DialogTitle><DialogDescription>{room.name} {tr('uiMemberProfileAgentTeamDetails')}</DialogDescription></DialogHeader>
            <RoomAgentExecutionSettings roomId={room.id} agentId={selection.id} onChanged={() => { void onChanged().catch(() => undefined) }} />
          </DialogContent>
        </Dialog>
      )}
      {removing && (
        <Dialog open onOpenChange={open => { if (!busy) setRemoving(open) }}>
          <DialogContent>
            <DialogHeader><DialogTitle>{tr('uiArchiveTeamQuestion', {name: room.name})}</DialogTitle><DialogDescription>{tr('uiTheTeamWillLeaveTheActiveListAgentTeamDetails')}</DialogDescription></DialogHeader>
            {error && <p role="alert" className="text-xs text-destructive">{error}</p>}
            <DialogFooter><Button variant="secondary" disabled={busy} onClick={() => setRemoving(false)}>{tr('uiCancel')}</Button><Button variant="destructive" disabled={busy} onClick={() => void remove()}>{busy && <LoaderCircle className="size-4 animate-spin" />}{tr('uiArchiveTeam')}</Button></DialogFooter>
          </DialogContent>
        </Dialog>
      )}
    </section>
  )
}
