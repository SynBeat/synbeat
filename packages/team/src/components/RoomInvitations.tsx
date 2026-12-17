import { useMessages } from '../messages.i18n'
import { useEffect, useState } from 'react'
import { Link, LoaderCircle } from 'lucide-react'
import { api, desktopTransport, type RoomInvitation, type RoomInvitationPreview } from '../api'
import { roomInvitationCode, roomInvitationLink } from '../roomInvitationLink'
import { isNativeMobile } from '../mobileNative'
import { Button } from './ui/button'
import { Input } from './ui/input'
import { Checkbox } from './ui/checkbox'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from './ui/dialog'

const errorText = (error: unknown) => error instanceof Error ? error.message : String(error)

export function RoomInvitationPanel({ roomId }: { roomId: string }) {
  const tr = useMessages()
  const [open, setOpen] = useState(false)
  const [items, setItems] = useState<RoomInvitation[]>([])
  const [canInviteOrganization, setCanInviteOrganization] = useState(false)
  const [includeOrganization, setIncludeOrganization] = useState(false)
  const [created, setCreated] = useState<(RoomInvitation & { code: string }) | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  useEffect(() => {
    if (!open) return
    let live = true
    setBusy(true); setError(''); setCreated(null); setIncludeOrganization(false)
    api.roomInvitations(roomId).then(result => { if (live) { setItems(result.items); setCanInviteOrganization(result.can_invite_organization) } })
      .catch(reason => { if (live) setError(errorText(reason)) }).finally(() => { if (live) setBusy(false) })
    return () => { live = false }
  }, [open, roomId])
  const act = async (action: () => Promise<void>) => {
    if (busy) return
    setBusy(true); setError('')
    try { await action() } catch (reason) { setError(errorText(reason)) } finally { setBusy(false) }
  }
  const link = created && !desktopTransport() && !isNativeMobile() ? roomInvitationLink(created.code, location.href) : ''
  return <>
    <Button variant="outline" size="sm" onClick={() => setOpen(true)}><Link className="size-3.5" />{tr('uiGroupInvitationLink')}</Button>
    <Dialog open={open} onOpenChange={value => { if (!busy) setOpen(value) }}><DialogContent className="max-h-[85dvh] overflow-y-auto sm:max-w-[440px]">
      <DialogHeader><DialogTitle>{tr('uiInviteColleaguesToTheGroup')}</DialogTitle><DialogDescription>{tr('uiThisInvitationWorksOnceAndExpiresIn')}</DialogDescription></DialogHeader>
      {error && <p role="alert" className="text-xs text-destructive">{error}</p>}
      {canInviteOrganization && <label className="flex items-start gap-2 text-xs"><Checkbox checked={includeOrganization} disabled={busy} onCheckedChange={value => setIncludeOrganization(value === true)} /><span>{tr('uiAlsoInviteToTheOrganization')}<span className="mt-1 block text-muted-foreground">{tr('uiForColleaguesOutsideTheOrganizationTheyMust')}</span></span></label>}
      {!includeOrganization && <p className="text-xs text-muted-foreground">{tr('uiOnlyExistingOrganizationMembersCanUseThis')}</p>}
      <Button disabled={busy} onClick={() => void act(async () => { const invitation = await api.createRoomInvitation(roomId, includeOrganization); setCreated(invitation); setItems(previous => [...previous, invitation]) })}>{busy && <LoaderCircle className="size-4 animate-spin" />}{tr('uiGenerateSingleUseInvitation')}</Button>
      {created && <div className="grid gap-2 rounded-lg bg-secondary p-3"><label className="grid gap-1 text-xs">{tr('uiGroupInvitationCode')}<Input aria-label={tr('uiGroupInvitationCode')} readOnly value={created.code} onFocus={event => event.target.select()} /></label>{link && <label className="grid gap-1 text-xs">{tr('uiGroupInvitationLink')}<Input aria-label={tr('uiGroupInvitationLink')} readOnly value={link} onFocus={event => event.target.select()} /></label>}<p className="text-xs text-muted-foreground">{tr('uiColleaguesCanAlsoPasteTheCodeIn')}</p></div>}
      {items.filter(item => item.status === 'pending').map(item => <div key={item.id} className="flex items-center justify-between gap-2 text-xs"><span>{item.join_organization ? tr('uiOrganizationAndGroupInvitation') : tr('uiGroupInvitation')} · {new Date(item.expires_at).toLocaleDateString()} {tr('uiExpires')}</span><Button size="sm" variant="ghost" disabled={busy} onClick={() => void act(async () => { await api.revokeRoomInvitation(roomId, item.id); setItems(previous => previous.filter(row => row.id !== item.id)); if (created?.id === item.id) setCreated(null) })}>{tr('uiRevoke')}</Button></div>)}
    </DialogContent></Dialog>
  </>
}

export function RoomJoinDialog({ open, onOpenChange, onJoined }: { open: boolean; onOpenChange: (open: boolean) => void; onJoined: (roomId: string) => Promise<void> }) {
  const tr = useMessages()
  const [code, setCode] = useState(() => roomInvitationCode())
  const [preview, setPreview] = useState<RoomInvitationPreview | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  useEffect(() => { if (open) { const incoming = roomInvitationCode(); if (incoming) setCode(incoming); setPreview(null); setError('') } }, [open])
  const submit = async () => {
    if (busy) return
    setBusy(true); setError('')
    try {
      const token = roomInvitationCode(code)
      if (!preview) { setPreview(await api.previewRoomInvitation(token)); setCode(token) }
      else {
        const result = await api.acceptRoomInvitation(token)
        const hash = new URLSearchParams(location.hash.slice(1)); hash.delete('join_room')
        history.replaceState(null, '', location.pathname + location.search + (hash.size ? '#' + hash.toString() : ''))
        setCode(''); setPreview(null); onOpenChange(false); await onJoined(result.room_id)
      }
    } catch (reason) { setError(errorText(reason)) } finally { setBusy(false) }
  }
  return <Dialog open={open} onOpenChange={value => { if (!busy) onOpenChange(value) }}><DialogContent className="sm:max-w-[440px]">
    <DialogHeader><DialogTitle>{tr('uiJoinAGroupChat')}</DialogTitle><DialogDescription>{tr('uiPasteAGroupInvitationLinkOrCode')}</DialogDescription></DialogHeader>
    <form className="grid gap-3" onSubmit={event => { event.preventDefault(); void submit() }}>
      <Input aria-label={tr('uiGroupInvitationLinkOrCode')} value={code} disabled={busy} onChange={event => { setCode(event.target.value); setPreview(null); setError('') }} placeholder={tr('uiPasteAnInvitationLinkOrCode')} />
      {preview && <div className="grid gap-2 rounded-lg bg-secondary p-3 text-xs"><p>{preview.invited_by} {tr('uiInvitedYouToJoin')} <strong>{preview.room_name}</strong></p><p>{tr('uiOrganizationRoomJoinDialog')}{preview.organization_name}</p>{preview.needs_organization_membership && <p className="font-medium">{tr('uiYouWillAlsoJoinTheOrganizationAs')}</p>}<p className="text-muted-foreground">{preview.access_description}</p><p>{tr('uiAfterJoiningOpenGroupDetailsToAdd')}</p></div>}
      {error && <p role="alert" className="text-xs text-destructive">{error}</p>}
      <Button disabled={busy || !code.trim()}>{busy && <LoaderCircle className="size-4 animate-spin" />}{preview ? preview.needs_organization_membership ? tr('uiJoinOrganizationAndGroup') : tr('uiJoinGroup') : tr('uiReviewInvitation')}</Button>
    </form>
  </DialogContent></Dialog>
}
