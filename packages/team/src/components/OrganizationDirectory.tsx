import { localText } from '../language'
import { useMessages } from '../messages.i18n'
import { useCallback, useEffect, useRef, useState } from 'react'
import { Building2, Check, ChevronDown, Link, LoaderCircle, LogOut, Plus } from 'lucide-react'
import { api, clearSession, desktopTransport, type OrganizationInfo, type OrganizationInvitation, type OrganizationMember } from '../api'
import { avatarImage } from '../avatarAssets'
import { cn } from '../lib/utils'
import { Alert, AlertDescription, AlertIcon } from './ui/alert'
import { Button } from './ui/button'
import { DangerZone, EmptyCard, InsetGroup, PageHeader, Section, SegmentedControl } from './ui/detail-primitives'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from './ui/dialog'
import { Input } from './ui/input'
import { Label } from './ui/label'
import { NativeSelect } from './ui/native-select'
import { Popover, PopoverContent, PopoverTrigger } from './ui/popover'

export function invitationCode() {
  return new URLSearchParams(location.hash.slice(1)).get('join') || ''
}
const roleLabel = (role: string) => ({ owner: localText("Owner", "所有者"), admin: localText("Admin", "管理员"), member: localText("Member", "成员") })[role] || localText("Member", "成员")

/** Contacts uses the compact trigger; Settings shares the same member and invitation UI. */
export function OrganizationDirectory({ onChanged, compact = false, active: visible = true, loginOrganization }: {
  onChanged: () => Promise<void>; compact?: boolean; active?: boolean
  loginOrganization?: { currentId: string; personalId: string; onSwitch: (id: string) => Promise<void> }
}) {
  const tr = useMessages()
  const [organizations, setOrganizations] = useState<OrganizationInfo[]>([])
  const [selected, select] = useState('')
  const [menuOpen, setMenuOpen] = useState(false)
  const [panel, setPanel] = useState<'members' | 'entry' | null>(() => invitationCode() ? 'entry' : null)
  const [entryMode, setEntryMode] = useState<'join' | 'create'>('join')
  const [members, setMembers] = useState<OrganizationMember[]>([])
  const [pending, setPending] = useState<OrganizationInvitation[]>([])
  const [sent, setSent] = useState<OrganizationInvitation[]>([])
  const [code, setCode] = useState(invitationCode)
  const [preview, setPreview] = useState<OrganizationInvitation | null>(null)
  const [name, setName] = useState('')
  const [invitation, setInvitation] = useState<{ link: string; code: string } | null>(null)
  const [confirmAction, setConfirmAction] = useState<{ kind: 'remove'; member: OrganizationMember } | { kind: 'leave' } | null>(null)
  const [busy, setBusy] = useState(false)
  const [loading, setLoading] = useState(true)
  const [loadingMembers, setLoadingMembers] = useState(false)
  const [error, setError] = useState('')
  const [revision, refresh] = useState(0)
  const org = organizations.find(item => item.id === selected)
  const manager = org?.role === 'owner' || org?.role === 'admin'
  const showMembers = visible && (!compact || panel === 'members')
  const previousOrganization = useRef('')
  const report = useCallback((e: unknown) => setError(e instanceof Error ? e.message : String(e)), [])
  useEffect(() => {
    if (!visible) return
    let active = true
    setLoading(true)
    api.organizations().then(list => {
      if (!active) return
      setOrganizations(list.items)
      select(previous => list.items.some(item => item.id === previous) ? previous : list.items[0]?.id || '')
    }).catch(e => { if (active) report(e) }).finally(() => { if (active) setLoading(false) })
    api.organizationInvitations().then(invitations => { if (active) setPending(invitations.items) }).catch(e => { if (active) report(e) })
    return () => { active = false }
  }, [revision, report, visible])
  useEffect(() => {
    let active = true
    if (previousOrganization.current !== selected) { setMembers([]); setSent([]); setInvitation(null); previousOrganization.current = selected }
    setLoadingMembers(Boolean(selected && showMembers))
    if (selected && showMembers) api.members(selected)
      .then(list => { if (active) setMembers(list.items) })
      .catch(e => { if (active) report(e) }).finally(() => { if (active) setLoadingMembers(false) })
    if (selected && showMembers && manager) api.sentOrganizationInvitations(selected)
      .then(invitations => { if (active) setSent(invitations.items) }).catch(e => { if (active) report(e) })
    return () => { active = false }
  }, [selected, manager, showMembers, revision, report])
  const act = async (action: () => Promise<void>, changed = false) => {
    if (busy) return
    setBusy(true); setError('')
    try { await action(); if (changed) { refresh(n => n + 1); await onChanged() } }
    catch (e) { report(e) } finally { setBusy(false) }
  }
  const accept = async (input: { code?: string; id?: string }) => {
    const result = await api.acceptOrganizationInvitation(input)
    select(result.organization_id); setPreview(null); setCode(''); setPanel(compact ? 'members' : null)
    if (invitationCode()) history.replaceState(null, '', location.pathname + location.search)
  }
  const openEntry = () => { setMenuOpen(false); setError(''); setPanel('entry') }

  const selector = (
    <Popover open={menuOpen} onOpenChange={setMenuOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          data-testid="organization-switcher"
          aria-label={tr('workspaceChooseOrganization')}
          title={org?.name || tr('workspaceCreateOrJoinAnOrganization')}
          className={cn(
            compact
              ? 'ml-auto flex h-8 min-w-0 max-w-[164px] shrink cursor-pointer items-center gap-1.5 rounded-lg px-2 text-[13px] font-medium text-foreground/80 transition-colors hover:bg-secondary hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring'
              : 'inline-flex h-9 max-w-full cursor-pointer items-center gap-2 rounded-[var(--radius-control)] border border-input bg-card px-3 text-xs font-medium text-foreground shadow-xs transition-colors hover:bg-secondary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
          )}
        >
          <Building2 className={cn('shrink-0 text-muted-foreground', compact ? 'size-4' : 'size-3.5')} />
          <span className="truncate">{loading && !org ? tr('workspaceLoadingOrganizations') : org?.name || tr('workspaceCreateOrJoinAnOrganization')}</span>
          <ChevronDown className="size-3.5 shrink-0 text-muted-foreground" />
        </button>
      </PopoverTrigger>
      <PopoverContent align="end" className="w-64 p-1.5" aria-label={tr('workspaceOrganizations')}>
        <p className="m-0 px-2.5 pt-1.5 pb-1.5 text-[11px] font-medium text-muted-foreground">{tr('workspaceMyOrganizations')}</p>
        <div className="max-h-[min(320px,50dvh)] overflow-y-auto">
          {organizations.map(item => (
            <button
              key={item.id}
              type="button"
              aria-pressed={item.id === selected}
              disabled={busy}
              className={cn(
                'flex w-full cursor-pointer items-center gap-2.5 rounded-lg px-2.5 py-2 text-left transition-colors hover:bg-[var(--row-hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
                item.id === selected && 'bg-[var(--row-active)]',
              )}
              onClick={() => { select(item.id); setError(''); setMenuOpen(false); if (compact) setPanel('members') }}
            >
              <span className="grid size-8 shrink-0 place-items-center rounded-lg bg-secondary text-foreground/80"><Building2 className="size-4" /></span>
              <span className="min-w-0 flex-1">
                <strong className="block truncate text-xs font-medium text-foreground">{item.name}</strong>
                <small className="block text-[11px] text-muted-foreground">
                  {roleLabel(item.role)}{loginOrganization?.currentId === item.id ? ' ' + tr('workspaceSignedIn') : ''}
                </small>
              </span>
              {item.id === selected && <Check className="size-3.5 shrink-0 text-foreground" />}
            </button>
          ))}
          {!organizations.length && <p className="m-0 px-2.5 py-3 text-xs text-muted-foreground">{loading ? tr('uiLoadingAgentFollowupSettings') : tr('workspaceYouHavenTJoinedAnyOrganizations')}</p>}
        </div>
        {error && !panel && (
          <div role="alert" className="px-2.5 py-2 text-xs text-destructive">
            {error}
            <button type="button" className="ml-2 underline" onClick={() => { setError(''); refresh(n => n + 1) }}>{tr('uiRetry')}</button>
          </div>
        )}
        <div className="mt-1 border-t border-border pt-1">
          <button type="button" className="flex w-full cursor-pointer items-center gap-2.5 rounded-lg px-2.5 py-2 text-left text-xs font-medium text-foreground transition-colors hover:bg-[var(--row-hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring" onClick={openEntry}>
            <Plus className="size-4 text-muted-foreground" />
            <span>{tr('workspaceCreateOrJoinAnOrganization')}</span>
            {pending.length > 0 && <span className="ml-auto rounded-full bg-secondary px-1.5 py-0.5 text-[11px] font-medium tabular-nums text-foreground">{pending.length}</span>}
          </button>
        </div>
      </PopoverContent>
    </Popover>
  )

  const errorNotice = error && (
    <Alert variant="destructive">
      <AlertIcon variant="destructive" />
      <AlertDescription className="text-xs">{error}</AlertDescription>
    </Alert>
  )

  const pendingSent = sent.filter(item => item.status === 'pending')
  const isCurrentLoginOrg = Boolean(loginOrganization && org && loginOrganization.currentId === org.id)

  const directory = (
    <div data-testid="organization-members" className="min-w-0 space-y-6">
      {errorNotice}
      {org ? (
        <>
          <InsetGroup>
            <div className="flex flex-wrap items-center gap-3.5 px-4 py-4">
              <span className="grid size-10 shrink-0 place-items-center rounded-xl bg-secondary text-foreground/80">
                <Building2 className="size-5" />
              </span>
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-2">
                  <h3 className="m-0 truncate text-sm font-semibold text-foreground" title={org.name}>{org.name}</h3>
                  {isCurrentLoginOrg && (
                    <span className="inline-flex items-center rounded-full bg-emerald-500/10 px-2 py-0.5 text-[11px] font-medium text-emerald-700 dark:text-emerald-400">{tr('workspaceActiveSpace')}</span>
                  )}
                </div>
                <p className="m-0 mt-0.5 text-xs text-muted-foreground">
                  {roleLabel(org.role)}<span className="mx-1.5">·</span>{loadingMembers ? tr('workspaceLoadingMembers') : tr('workspaceMembers', { count: members.length })}
                </p>
              </div>
              {loginOrganization && (
                <div className="flex shrink-0 flex-wrap items-center gap-2">
                  {isCurrentLoginOrg ? (
                    <Button type="button" variant="ghost" size="sm" disabled={busy || loading} onClick={() => void act(() => loginOrganization.onSwitch(loginOrganization.personalId))}>
                      {tr('workspaceSwitchToPersonalSpace')}
                    </Button>
                  ) : (
                    <Button type="button" variant="outline" size="sm" disabled={busy || loading} onClick={() => void act(() => loginOrganization.onSwitch(org.id))}>
                      {tr('workspaceSwitchToThisSpace')}
                    </Button>
                  )}
                </div>
              )}
            </div>
          </InsetGroup>

          <Section
            title={tr('workspaceOrganizationMembers')}
            count={!loadingMembers ? members.length : undefined}
            action={manager && (
              <Button
                size="sm"
                variant="outline"
                disabled={busy}
                onClick={() => void act(async () => {
                  const next = await api.addMember(selected, { username: '' })
                  const url = new URL(location.href)
                  url.hash = new URLSearchParams({ join: next.code }).toString()
                  const webPage = !desktopTransport() && ['https:', 'http:'].includes(url.protocol) && !['localhost', '127.0.0.1'].includes(url.hostname)
                  setInvitation({ link: webPage ? url.href : '', code: next.code }); setSent(items => [...items, next])
                })}
              >
                <Plus className="size-3.5" />{tr('workspaceInviteMembers')}
              </Button>
            )}
          >
            {invitation && (
              <InsetGroup padded className="border-foreground/15 bg-muted/35">
                <div className="flex items-center gap-2 text-xs font-medium text-foreground">
                  <Link className="size-3.5 text-muted-foreground" />{tr('workspaceInvitationCreatedValidFor7Days')}
                </div>
                <div className="grid gap-3">
                  <label className="grid gap-1.5 text-xs text-muted-foreground">
                    {tr('workspaceSendTheSingleUseInviteCodeTo')}
                    <Input aria-label={tr('workspaceSingleUseInviteCode')} className="bg-card font-mono text-xs" readOnly value={invitation.code} onFocus={e => e.target.select()} />
                  </label>
                  {invitation.link && (
                    <label className="grid gap-1.5 text-xs text-muted-foreground">
                      {tr('workspaceInviteLink')}
                      <Input className="bg-card text-xs" readOnly value={invitation.link} onFocus={e => e.target.select()} />
                    </label>
                  )}
                </div>
              </InsetGroup>
            )}

            <InsetGroup as="ul" className={compact ? 'max-h-[min(360px,45dvh)] overflow-y-auto' : undefined}>
              {loadingMembers && !members.length ? (
                <li role="status" className="flex items-center justify-center gap-2 p-6 text-xs text-muted-foreground">
                  <LoaderCircle className="size-4 animate-spin" />{tr('uiLoadingMembers')}
                </li>
              ) : members.map(member => (
                <li key={member.user_id} className="grid min-w-0 grid-cols-[36px_minmax(0,1fr)_auto] items-center gap-x-2.5 px-3 py-3 sm:px-4">
                  <img src={avatarImage('human', member.user_id, member.avatar_data_url)} alt="" className="size-9 shrink-0 rounded-full object-cover" />
                  <div className="min-w-0 flex-1">
                    <strong className="block truncate text-sm font-medium text-foreground" title={member.username}>{member.username}</strong>
                    <small className="mt-0.5 block truncate text-xs text-muted-foreground">{member.email || roleLabel(member.membership_role)}</small>
                  </div>
                  <div className="col-start-3 flex shrink-0 items-center justify-end gap-1.5">
                    {org.role === 'owner' ? (
                      <NativeSelect
                        className="h-8 min-h-8 w-[92px] shrink-0 sm:w-[108px]"
                        innerClassName="pl-2.5 pr-7 text-xs"
                        aria-label={tr('workspaceOrganizationRole', { name: member.username })}
                        value={member.membership_role}
                        disabled={busy}
                        onChange={e => void act(async () => { await api.updateMember(member.user_id, { role: e.target.value }, selected) }, true)}
                      >
                        <option value="owner">{tr('orgOwner')}</option>
                        <option value="admin">{tr('orgAdmin')}</option>
                        <option value="member">{tr('organization')}</option>
                      </NativeSelect>
                    ) : (
                      <span className="shrink-0 rounded-md bg-secondary px-2 py-1 text-[11px] font-medium text-muted-foreground">{roleLabel(member.membership_role)}</span>
                    )}
                    {manager && member.membership_role !== 'owner' && (
                      <Button
                        size="sm"
                        variant="ghost"
                        className="h-8 min-h-8 shrink-0 px-2 text-xs text-muted-foreground hover:bg-destructive/10 hover:text-destructive"
                        aria-label={tr('workspaceRemoveMember') + ' ' + member.username}
                        disabled={busy}
                        onClick={() => setConfirmAction({ kind: 'remove', member })}
                      >
                        {tr('uiRemove')}
                      </Button>
                    )}
                  </div>
                </li>
              ))}
              {!loadingMembers && !members.length && <li className="p-6 text-center text-xs text-muted-foreground">{tr('workspaceNoMembersToDisplay')}</li>}
            </InsetGroup>
          </Section>

          {pendingSent.length > 0 && (
            <Section title={tr('workspacePendingInvitations')} count={pendingSent.length}>
              <InsetGroup>
                {pendingSent.map(item => (
                  <div key={item.id} className="flex items-center justify-between gap-3 px-4 py-3">
                    <span className="min-w-0 truncate text-sm text-foreground">{item.username || tr('workspaceSingleUseInvitation')}</span>
                    <Button size="sm" variant="ghost" className="text-muted-foreground hover:text-destructive" disabled={busy} onClick={() => void act(async () => { await api.revokeOrganizationInvitation(selected, item.id) }, true)}>{tr('uiRevoke')}</Button>
                  </div>
                ))}
              </InsetGroup>
            </Section>
          )}

          <DangerZone
            items={[{
              label: tr('workspaceLeaveOrganization'),
              description: tr('workspaceLeaveAndStopUsingItsSharedModels', { name: org.name }),
              actionLabel: tr('workspaceLeaveOrganization'),
              icon: <LogOut className="size-3.5" />,
              disabled: busy,
              onAction: () => setConfirmAction({ kind: 'leave' }),
            }]}
          />
        </>
      ) : (
        <EmptyCard
          icon={<Building2 />}
          title={loading ? tr('workspaceLoadingOrganization') : tr('workspaceYouHavenTJoinedAnyOrganizations')}
          description={tr('workspaceJoinAnOrganizationToShareModelServices')}
          action={<Button size="sm" variant="outline" onClick={openEntry}>{tr('workspaceCreateOrJoinAnOrganization')}</Button>}
        />
      )}
    </div>
  )

  return (
    <div className={compact ? 'ml-auto min-w-0' : 'min-w-0 space-y-7'}>
      {compact ? selector : (
        <>
          <PageHeader
            title={tr('workspaceOrganizationsAndMembers')}
            description={tr('workspaceManageYourOrganizationsMemberRolesAndSingle')}
            actions={selector}
          />
          {directory}
        </>
      )}

      <Dialog open={panel !== null} onOpenChange={open => { if (!open && !busy) setPanel(null) }}>
        <DialogContent className="max-h-[85dvh] grid-cols-1 overflow-y-auto p-4 sm:max-w-[520px] sm:p-6">
          <DialogHeader>
            <DialogTitle>{panel === 'entry' ? tr('workspaceCreateOrJoinAnOrganization') : tr('workspaceOrganizationsAndMembers')}</DialogTitle>
            <DialogDescription>{panel === 'entry' ? tr('workspaceJoinAColleagueSOrganizationWithAn') : tr('workspaceViewMembersAndManageCollaborationAndInvitations')}</DialogDescription>
          </DialogHeader>
          {panel === 'members' ? directory : (
            <div className="grid min-w-0 gap-4">
              {errorNotice}
              {pending.length > 0 && (
                <InsetGroup>
                  {pending.map(item => (
                    <div key={item.id} className="flex flex-wrap items-center gap-2 px-3.5 py-3">
                      <div className="min-w-0 flex-1 basis-32">
                        <strong className="block truncate text-sm font-medium">{item.organization_name}</strong>
                        <small className="text-xs text-muted-foreground">{tr('workspaceInvitedYouToJoin')}</small>
                      </div>
                      <Button size="sm" disabled={busy} onClick={() => void act(() => accept({ id: item.id }), true)}>{tr('workspaceAccept')}</Button>
                      <Button size="sm" variant="ghost" disabled={busy} onClick={() => void act(async () => { await api.declineOrganizationInvitation(item.id) }, true)}>{tr('reject')}</Button>
                    </div>
                  ))}
                </InsetGroup>
              )}
              <SegmentedControl
                ariaLabel={tr('workspaceJoinOrCreateAnOrganization')}
                fullWidth
                value={entryMode}
                onChange={setEntryMode}
                options={[{ value: 'join', label: tr('workspaceJoinOrganization') }, { value: 'create', label: tr('workspaceCreateOrganization') }]}
              />
              {entryMode === 'join' ? (
                <form className="grid gap-3" onSubmit={e => { e.preventDefault(); void act(async () => { let value = code.trim(); if (value.includes('#')) value = new URLSearchParams(value.split('#')[1]).get('join') || ''; setPreview(await api.previewOrganizationInvitation(value)); setCode(value) }) }}>
                  <div className="grid gap-1.5"><Label htmlFor="organization-invitation">{tr('workspaceInviteLinkOrCode')}</Label><Input id="organization-invitation" value={code} placeholder={tr('workspacePasteYourColleagueSInvitation')} onChange={e => { setCode(e.target.value); setPreview(null) }} /></div>
                  {preview && <p className="m-0 rounded-lg bg-secondary/70 px-3 py-2 text-xs leading-relaxed">{preview.invited_by ? preview.invited_by + ' ' + tr('uiInvitedYouToJoin') : tr('workspaceAboutToJoin')} <strong>{preview.organization_name}</strong></p>}
                  {preview ? <Button type="button" disabled={busy} onClick={() => void act(() => accept({ code }), true)}>{tr('workspaceConfirmAndJoin')}</Button> : <Button disabled={busy || !code.trim()}>{tr('workspaceViewInvitation')}</Button>}
                </form>
              ) : (
                <form className="grid gap-3" onSubmit={e => { e.preventDefault(); void act(async () => { const result = await api.createOrganization(name.trim()); setName(''); select(result.id); setPanel(compact ? 'members' : null) }, true) }}>
                  <div className="grid gap-1.5"><Label htmlFor="organization-name">{tr('workspaceOrganizationName')}</Label><Input id="organization-name" value={name} maxLength={120} placeholder={tr('workspaceEGDesignStudio')} onChange={e => setName(e.target.value)} /></div>
                  <Button disabled={busy || !name.trim()}>{tr('workspaceCreateOrganization')}</Button>
                </form>
              )}
            </div>
          )}
        </DialogContent>
      </Dialog>

      <Dialog open={confirmAction !== null} onOpenChange={open => { if (!open && !busy) setConfirmAction(null) }}>
        <DialogContent className="max-w-[390px]" role="alertdialog" hideClose>
          {confirmAction?.kind === 'remove' ? (
            <>
              <DialogHeader>
                <DialogTitle>{tr('workspaceRemove2', { name: confirmAction.member.username })}</DialogTitle>
                <DialogDescription>{tr('workspaceThisMemberWillLoseAccessToShared')}</DialogDescription>
              </DialogHeader>
              <DialogFooter className="mt-4 flex-row gap-2">
                <Button variant="secondary" disabled={busy} onClick={() => setConfirmAction(null)}>{tr('uiCancel')}</Button>
                <Button variant="destructive" disabled={busy} onClick={() => void act(async () => { await api.removeMember(confirmAction.member.user_id, selected); setConfirmAction(null) }, true)}>{tr('workspaceConfirmRemoval')}</Button>
              </DialogFooter>
            </>
          ) : confirmAction?.kind === 'leave' && org ? (
            <>
              <DialogHeader>
                <DialogTitle>{tr('workspaceLeave', { name: org.name })}</DialogTitle>
                <DialogDescription>{tr('workspaceYouWillLoseAccessToTheOrganization')}</DialogDescription>
              </DialogHeader>
              <DialogFooter className="mt-4 flex-row gap-2">
                <Button variant="secondary" disabled={busy} onClick={() => setConfirmAction(null)}>{tr('uiCancel')}</Button>
                <Button variant="destructive" disabled={busy} onClick={() => void act(async () => {
                  const result = await api.leaveOrganization(selected)
                  setConfirmAction(null)
                  if (result.sign_in_required) { await clearSession(); location.reload() }
                }, true)}>{tr('workspaceConfirmDeparture')}</Button>
              </DialogFooter>
            </>
          ) : null}
        </DialogContent>
      </Dialog>
    </div>
  )
}
