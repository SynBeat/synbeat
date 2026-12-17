import { localText } from '../language'
import { useMessages } from '../messages.i18n'
import type { RoomJoinConsent } from '@synbeat/types'
import { isTeamRuntime } from '@synbeat/types'
import { useRef, useState } from 'react'
import { LoaderCircle, Plus, Search } from 'lucide-react'
import { avatarImage } from '../avatarAssets'
import type { Agent, Room } from '../api'
import { changeAgentTeamMember } from '../agentTeamMembership'
import { Button } from './ui/button'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from './ui/dialog'
import { Input } from './ui/input'

/** Reuse team configuration and execution setup, rather than ordinary group invites. */
export function useAgentTeamMembership(room: Room, onChanged: () => void | Promise<void>) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const pending = useRef(false)
  const change = async (agentId: string, operation: 'add' | 'remove', authorizeExecution?: RoomJoinConsent) => {
    if (pending.current) return false
    pending.current = true; setBusy(true); setError('')
    try {
      await changeAgentTeamMember(room.id, agentId, operation, authorizeExecution)
      await onChanged()
      return true
    } catch (reason) { setError(reason instanceof Error ? reason.message : localText("Could not update team members", "调整团队成员失败")); return false }
    finally { pending.current = false; setBusy(false) }
  }
  return { busy, error, change }
}

export function AgentTeamMemberPicker({ open, onOpenChange, agents, memberIds, busy, disabled, error, onAdd, cloud }: {
  open: boolean; onOpenChange: (open: boolean) => void; agents: Agent[]; memberIds: string[]
  busy: boolean; disabled?: boolean; error: string; cloud?: boolean; onAdd: (agentId: string, authorizeExecution?: RoomJoinConsent) => Promise<boolean>
}) {
  const tr = useMessages()
  const [query, setQuery] = useState('')
  const [pendingId, setPendingId] = useState<string | null>(null)
  const full = memberIds.length >= 8
  const candidates = agents.filter(agent => isTeamRuntime(agent.harnessKind) && !memberIds.includes(agent.id)
    && (!query.trim() || agent.name.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase())))
  return <Dialog open={open} onOpenChange={value => { if (!busy) { onOpenChange(value); if (!value) { setQuery('') } } }}>
    <DialogContent className="max-h-[90dvh] gap-3 overflow-y-auto sm:max-w-[420px]">
      <DialogHeader><DialogTitle>{tr('uiAddTeamMembers')}</DialogTitle><DialogDescription>{tr('uiChooseAgentsToJoinThisTeamYou')}</DialogDescription></DialogHeader>
      <div className="relative"><Search className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 size-4 text-muted-foreground" /><Input autoFocus aria-label={tr('uiSearchTeamAgents')} className="h-11 pl-9" placeholder={tr('uiSearchAgentsByName')} value={query} onChange={event => setQuery(event.target.value)} /></div>
      {error && <p role="alert" className="text-xs text-destructive">{error}</p>}
      {full && <p role="status" className="text-sm text-muted-foreground">{tr('uiThisTeamAlreadyHas8MembersRemove')}</p>}
      {disabled && <p role="status" className="text-[11px] text-muted-foreground">{tr('uiWaitForTheTeamToFinishOrAgentTeamDetails')}</p>}
      <div className="min-h-16 max-h-[min(320px,45dvh)] overflow-y-auto" data-testid="team-invite-member-list">{candidates.length ? candidates.map(agent => <Button key={agent.id} variant="ghost" className="h-auto w-full justify-start gap-3 p-2.5" disabled={disabled || busy || full} aria-label={`${tr('uiAddAgentTeamMemberPicker')}${agent.name}`}
        onClick={async () => { setPendingId(agent.id)
          try { if (await onAdd(agent.id, cloud ? true : undefined)) { setQuery(''); onOpenChange(false) } }
          finally { setPendingId(null) }
        }}>
        <img src={avatarImage('agent', agent.id, agent.avatarDataUrl, agent.avatarAsset)} alt="" className="size-[37px] shrink-0 rounded-[10px] object-cover" /><span className="min-w-0 flex-1 truncate text-left text-sm">{agent.name}</span>{busy && pendingId === agent.id ? <LoaderCircle className="size-4 motion-safe:animate-spin" /> : <Plus className="size-4" />}
      </Button>) : <div className="grid min-h-16 place-items-center text-sm text-muted-foreground">{query.trim() ? tr('uiNoMatchingAgentsFound') : tr('uiNoAgentsAvailableCreateOneInContacts')}</div>}</div>
    </DialogContent>
  </Dialog>
}
