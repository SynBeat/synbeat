import { useMessages } from '../messages.i18n'
import { isTeamRuntime } from '@synbeat/types'
import { useState } from 'react'
import { Bot, MessageCircleMore, Plus, UserPlus, Users } from 'lucide-react'
import type { Agent } from '../api'
import { Popover, PopoverContent, PopoverTrigger } from './ui/popover'

/** Messages and contacts share the same creation entries and team prerequisites. */
export function ConversationCreateMenu({ agents, label, onAddContact, onCreateRoom, onCreateAgent, onCreateTeam }: {
  agents: Agent[]; label?: string; onAddContact: () => void; onCreateRoom: () => void
  onCreateAgent: () => void; onCreateTeam: () => void
}) {
  const tr = useMessages()
  const [open, setOpen] = useState(false)
  const canCreateTeam = agents.filter(agent => isTeamRuntime(agent.harnessKind)).length >= 2
  const entries = [
    { label: tr('addPerson'), icon: UserPlus, action: onAddContact },
    { label: tr('startRoom'), icon: MessageCircleMore, action: onCreateRoom },
    { label: tr('joinRoom'), icon: Users, action: () => window.dispatchEvent(new Event('synbeat:join-room')) },
    { label: tr('newAgent'), icon: Bot, action: onCreateAgent },
    { label: tr('newTeam'), icon: Users, action: onCreateTeam, disabled: !canCreateTeam },
  ]
  return <Popover open={open} onOpenChange={setOpen}>
    <PopoverTrigger asChild><button type="button" className="grid size-9 shrink-0 cursor-pointer place-items-center rounded-[10px] bg-primary text-primary-foreground shadow-xs transition-colors hover:bg-primary/90 max-[760px]:size-11 [&_svg]:size-4" aria-label={label ?? tr('addNew')} title={label ?? tr('addNew')}><Plus /></button></PopoverTrigger>
    <PopoverContent align="end" className="w-48 p-1.5">{entries.map(({ label: entryLabel, icon: Icon, action, disabled }) => <button type="button" key={entryLabel} className="flex w-full items-center gap-2 rounded-lg px-3 py-2 text-left text-xs hover:bg-accent disabled:opacity-50" disabled={disabled} title={disabled ? tr('teamPrereq') : undefined} onClick={() => { setOpen(false); action() }}><Icon className="size-4" />{entryLabel}</button>)}</PopoverContent>
  </Popover>
}
