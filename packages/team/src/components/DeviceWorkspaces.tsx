import { localText } from '../language'
import { useMessages } from '../messages.i18n'
import { useEffect, useRef, useState } from 'react'
import { RefreshCw } from 'lucide-react'
import type { AgentDeviceWorkspaceGrant, ExecutionDeviceList } from '@synbeat/types'
import { api } from '../api'
import { appendDeviceRoster } from '../deviceRoster'
import { mobileDeviceId } from '../mobileDeviceIdentity'
import { mobileDevicePlatform } from '../mobileNative'
import { Alert, AlertDescription, AlertIcon } from './ui/alert'
import { Button } from './ui/button'
import { Checkbox } from './ui/checkbox'
import { InsetGroup, PageHeader, Section, SettingRow } from './ui/detail-primitives'
import { Label } from './ui/label'
import { NativeSelect } from './ui/native-select'

const message = (error: unknown) => error instanceof Error ? error.message : localText("Action incomplete. Try again.", "操作未完成，请重试。")
const lastSeen = (value: string) => new Date(value).toLocaleString()

export function useMobileDevicePresence(account: string) {
  useEffect(() => {
    const platform = mobileDevicePlatform()
    if (!platform) return
    let active = true
    const heartbeat = () => {
      if (document.visibilityState === 'visible') void mobileDeviceId().then(id => {
        if (active && document.visibilityState === 'visible') return api.reportMobileDevice(id, platform)
      }).catch(() => undefined)
    }
    heartbeat()
    const timer = setInterval(heartbeat, 30_000)
    document.addEventListener('visibilitychange', heartbeat)
    window.addEventListener('synbeat:resume', heartbeat)
    window.addEventListener('online', heartbeat)
    return () => {
      active = false
      clearInterval(timer)
      document.removeEventListener('visibilitychange', heartbeat)
      window.removeEventListener('synbeat:resume', heartbeat)
      window.removeEventListener('online', heartbeat)
    }
  }, [account])
}

export function DevicesSettings({ agents, onAgent }: { agents: Record<string, string>; onAgent: (id: string) => void }) {
  const tr = useMessages()
  const [data, setData] = useState<ExecutionDeviceList>()
  const [error, setError] = useState('')
  const [revision, setRevision] = useState(0)
  const [currentPhone, setCurrentPhone] = useState<string>()
  const [removing, setRemoving] = useState<string>()
  const [loadingMore, setLoadingMore] = useState(false)
  const paging = useRef<AbortController | null>(null)
  const expanded = useRef(false)
  const loadMore = async () => {
    if (!data?.next_cursor || loadingMore) return
    const snapshot = data, controller = paging.current
    if (!controller) return
    expanded.current = true; setLoadingMore(true); setError('')
    try {
      const page = await api.executionDevices(controller.signal, snapshot.next_cursor!)
      if (!controller.signal.aborted) setData(appendDeviceRoster(snapshot, page))
    } catch (reason) { if (!controller.signal.aborted) setError(message(reason)) }
    finally { if (!controller.signal.aborted) setLoadingMore(false) }
  }
  const revokeComputer = async (id: string, epoch: string) => {
    setRemoving(id); setError('')
    try { await api.revokeExecutionDevice(id, epoch); setRevision(value => value + 1) }
    catch (reason) { setError(message(reason)) }
    finally { setRemoving(undefined) }
  }
  useEffect(() => {
    let active = true
    if (mobileDevicePlatform()) void mobileDeviceId().then(id => { if (active) setCurrentPhone(id) }).catch(() => undefined)
    return () => { active = false }
  }, [])
  const removePhone = async (id: string) => {
    setRemoving(id); setError('')
    try { await api.removeMobileDevice(id); setRevision(value => value + 1) }
    catch (reason) { setError(message(reason)) }
    finally { setRemoving(undefined) }
  }
  useEffect(() => {
    const controller = new AbortController()
    paging.current = controller; expanded.current = false; setLoadingMore(false); setData(undefined)
    let loading = false
    const load = () => {
      if (loading || expanded.current) return
      loading = true
      void api.executionDevices(controller.signal).then(value => {
        if (!controller.signal.aborted && !expanded.current) { setData(value); setError('') }
      }).catch(reason => { if (!controller.signal.aborted) setError(message(reason)) }).finally(() => { loading = false })
    }
    load()
    const timer = setInterval(load, 10_000)
    return () => { controller.abort(); clearInterval(timer) }
  }, [revision])

  return (
    <div className="space-y-7">
      <PageHeader
        title={tr('devices')}
        description={tr('workspaceViewCloudEnvironmentsConnectedComputersAndActive')}
        actions={<Button variant="outline" size="sm" onClick={() => setRevision(value => value + 1)}><RefreshCw className="size-3.5" />{tr('uiRefresh')}</Button>}
      />
      {error && <Alert variant="destructive"><AlertIcon variant="destructive" /><AlertDescription className="text-xs">{error}</AlertDescription></Alert>}
      {!data && !error && <InsetGroup padded><p role="status" className="m-0 text-xs text-muted-foreground">{tr('workspaceLoadingDevices')}</p></InsetGroup>}
      {data && (
        <>
          <Section title={tr('workspaceCloudService')}>
            <InsetGroup>
              <SettingRow
                label={tr('workspaceCloud')}
                description={error ? tr('workspaceCheckingHubConnection') : tr('workspaceHubConnectedSandbox', { status: data.cloud_available ? tr('workspaceAvailable') : tr('workspaceUnavailable') })}
                control={<span className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 text-[11px] font-medium ${data.cloud_available ? 'bg-emerald-500/10 text-emerald-700 dark:text-emerald-400' : 'bg-secondary text-muted-foreground'}`}><span className={`size-1.5 rounded-full ${data.cloud_available ? 'bg-emerald-500' : 'bg-muted-foreground/50'}`} />{data.cloud_available ? tr('workspaceAvailable') : tr('workspaceNotReady')}</span>}
              />
            </InsetGroup>
          </Section>

          <Section title={tr('workspaceComputer')} count={data.computers.length}>
            <InsetGroup>
              {data.computers.length ? data.computers.map(computer => (
                <div key={computer.id} className="space-y-2.5 px-4 py-3.5">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="min-w-0 flex-1">
                      <strong className="block break-all text-sm font-medium text-foreground">{computer.name} · {computer.platform === 'win32' ? 'Windows' : computer.platform === 'linux' ? 'Linux' : 'Mac'}</strong>
                      <span className="mt-0.5 block text-xs text-muted-foreground">{computer.revoked ? tr('uiRevoked') : computer.online ? tr('uiOnline') : tr('workspaceOfflineLastSeen', { time: lastSeen(computer.last_seen_at) })}</span>
                    </div>
                    {computer.epoch && !computer.revoked && (
                      <Button variant="outline" size="sm" className="border-destructive/25 text-destructive hover:bg-destructive/10 hover:text-destructive" disabled={Boolean(removing)} onClick={() => void revokeComputer(computer.id, computer.epoch!)}>{tr('workspaceRevokeConnection')}</Button>
                    )}
                  </div>
                  {data.grants.filter(grant => grant.device_id === computer.id).length > 0 && (
                    <div className="space-y-1.5 rounded-lg bg-muted/45 px-3 py-2.5">
                      {data.grants.filter(grant => grant.device_id === computer.id).map(grant => (
                        <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs" key={grant.id}>
                          {agents[grant.agent_id] ? <button className="cursor-pointer font-medium text-foreground underline decoration-border underline-offset-4 hover:decoration-foreground" type="button" onClick={() => onAgent(grant.agent_id)}>{agents[grant.agent_id]}</button> : null}
                          <span className="break-all text-muted-foreground">{grant.workspace_name} · {grant.read_only ? tr('uiReadOnly') : tr('uiReadAndWrite')}{grant.file_access ? ' ' + tr('workspaceCrossDeviceAccessAllowed') : ''}{grant.usable === false ? ' ' + tr('workspacePermissionExpiredConfirmAgainOnTheComputer') : ''}</span>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              )) : <p className="m-0 px-4 py-4 text-xs text-muted-foreground">{tr('workspaceNoConnectedDesktopApps')}</p>}
            </InsetGroup>
          </Section>

          <Section title={tr('workspacePhone')} count={data.phones.length} description={tr('workspaceRemoveRecordsForPhonesYouNoLonger')}>
            <InsetGroup>
              {data.phones.length ? data.phones.map(phone => (
                <div className="flex items-center gap-3 px-4 py-3.5" key={phone.id}>
                  <div className="min-w-0 flex-1 space-y-0.5">
                    <strong className="block text-sm font-medium text-foreground">{phone.platform === 'android' ? 'Android' : phone.platform === 'ios' ? 'iPhone' : tr('workspaceMobileBrowser')}{phone.id === currentPhone ? ' ' + tr('workspaceThisDevice') : ''}</strong>
                    <span className="block text-xs leading-relaxed text-muted-foreground">{phone.online ? tr('uiOnline') : tr('workspaceOfflineLastActive', { time: lastSeen(phone.last_seen_at) })}</span>
                  </div>
                  {!phone.online && phone.id !== currentPhone && (
                    <Button variant="ghost" size="sm" className="min-h-9 shrink-0 text-muted-foreground hover:text-destructive max-[760px]:min-h-11" disabled={Boolean(removing)} onClick={() => void removePhone(phone.id)}>{tr('workspaceRemoveRecord')}</Button>
                  )}
                </div>
              )) : <p className="m-0 px-4 py-4 text-xs text-muted-foreground">{tr('workspaceNoActivePhones')}</p>}
            </InsetGroup>
          </Section>

          {data.next_cursor && <Button variant="outline" size="sm" disabled={loadingMore} onClick={() => void loadMore()}>{loadingMore ? tr('uiLoadingAgentFollowupSettings') : tr('workspaceLoadMoreDevicesAndPermissions')}</Button>}
        </>
      )}
    </div>
  )
}

export function AgentWorkspacePermissions({ agentId, focused }: { agentId: string; focused?: boolean }) {
  const tr = useMessages()
  const heading = useRef<HTMLHeadingElement>(null)
  const [grants, setGrants] = useState<AgentDeviceWorkspaceGrant[]>()
  const [local, setLocal] = useState<Awaited<ReturnType<typeof api.localAgentWorkspaces>>>()
  const [workspace, setWorkspace] = useState('')
  const [readOnly, setReadOnly] = useState(true)
  const [projectMemory, setProjectMemory] = useState(false)
  const [fileAccess, setFileAccess] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [revision, setRevision] = useState(0)
  useEffect(() => {
    if (focused) heading.current?.scrollIntoView({ block: 'start' })
  }, [focused])
  useEffect(() => {
    setGrants(undefined); setLocal(undefined); setWorkspace(''); setError('')
  }, [agentId])
  useEffect(() => {
    const controller = new AbortController()
    let loading = false
    const load = () => {
      if (loading) return
      loading = true
      void (async () => {
        const items: AgentDeviceWorkspaceGrant[] = []
        let after: string | undefined
        do {
          const result = await api.agentDeviceWorkspaces(agentId, controller.signal, after)
          if (controller.signal.aborted) return items
          items.push(...result.items)
          if (result.next_cursor && after && result.next_cursor <= after) throw new Error(tr('workspaceThePermissionListChangedRefreshToContinue'))
          after = result.next_cursor ?? undefined
        } while (after)
        return [...new Map(items.map(item => [item.id, item])).values()]
      })().then(items => {
        if (!controller.signal.aborted) { setGrants(items); setError('') }
      }).catch(reason => { if (!controller.signal.aborted) setError(message(reason)) }).finally(() => { loading = false })
      if (window.synbeatDesktop) void api.localAgentWorkspaces(agentId, controller.signal).then(result => {
        if (!controller.signal.aborted) { setLocal(result); setWorkspace(value => value || result.current_id) }
      }).catch(() => undefined)
    }
    load()
    const timer = setInterval(load, 10_000)
    return () => { controller.abort(); clearInterval(timer) }
  }, [agentId, revision])
  const change = async (operation: () => Promise<unknown>) => {
    setBusy(true); setError('')
    try { await operation(); setRevision(value => value + 1) }
    catch (reason) { setError(message(reason)) }
    finally { setBusy(false) }
  }
  const pickDirectory = async () => {
    setBusy(true); setError('')
    try {
      const result = await api.pickAgentWorkspace(agentId)
      if (!('cancelled' in result)) {
        setLocal(old => old ? {
          ...old,
          items: old.items.some(item => item.id === result.workspace_id)
            ? old.items.map(item => item.id === result.workspace_id ? { ...item, name: result.name, location: result.location } : item)
            : [...old.items, { id: result.workspace_id, name: result.name, storage: 'local', location: result.location }],
        } : old)
        setWorkspace(result.workspace_id)
        setFileAccess(false)
        setRevision(value => value + 1)
      }
    } catch (reason) { setError(message(reason)) }
    finally { setBusy(false) }
  }
  const authorize = () => change(() => api.authorizeAgentWorkspace(agentId, {
    workspace_id: workspace, read_only: readOnly, project_memory: projectMemory, file_access: fileAccess,
  }))
  const selectedLocalItem = local?.items.find(item => item.id === workspace)
  const editingExistingGrant = Boolean(local?.node_id && grants?.some(grant => grant.device_id === local.node_id && grant.workspace_id === workspace))
  return (
    <Section title={tr('workspaceExecutionPermissions')} headingRef={heading}>
      {error && <Alert variant="destructive"><AlertIcon variant="destructive" /><AlertDescription className="text-xs">{error}</AlertDescription></Alert>}
      <InsetGroup>
        {grants?.length ? grants.map(grant => (
          <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-3" key={grant.id}>
            <span className="min-w-0 flex-1 break-all text-sm text-foreground">{grant.device_name} · {grant.workspace_name} · {grant.read_only ? tr('uiReadOnly') : tr('uiReadAndWrite')}{grant.file_access ? ' ' + tr('workspaceCrossDeviceAccessAllowed') : ''}{grant.usable === false ? ' ' + tr('workspacePermissionExpired') : ''}</span>
            <div className="flex shrink-0 items-center gap-1">
              {local?.node_id === grant.device_id && <Button variant="ghost" size="sm" disabled={busy} onClick={() => { setWorkspace(grant.workspace_id); setReadOnly(grant.read_only); setProjectMemory(grant.project_memory); setFileAccess(Boolean(grant.file_access)) }}>{tr('workspaceEditPermissions')}</Button>}
              <Button variant="ghost" size="sm" className="text-muted-foreground hover:bg-destructive/10 hover:text-destructive" disabled={busy} onClick={() => void change(() => api.revokeAgentWorkspace(agentId, grant.id, { version: grant.version, grant_id: grant.grant_id }))}>{tr('uiRevoke')}</Button>
            </div>
          </div>
        )) : grants ? (
          <p className="m-0 px-4 py-3.5 text-xs text-muted-foreground">{tr('workspaceNoAuthorizedDesktopWorkspaces')}</p>
        ) : null}
        {window.synbeatDesktop && local ? (
          <div className="space-y-3.5 bg-muted/25 px-4 py-4">
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-[minmax(0,1fr)_140px]">
              <div className="flex flex-col gap-1.5">
                <Label htmlFor={`local-workspace-${agentId}`} className="text-xs">{tr('workspaceFoldersOnThisComputer')}</Label>
                <div className="flex items-center gap-2">
                  <NativeSelect id={`local-workspace-${agentId}`} aria-label={tr('workspaceFoldersOnThisComputer')} className="min-w-0 flex-1" value={workspace} onChange={event => { setWorkspace(event.target.value); setFileAccess(false) }} disabled={busy || !local.connected}>
                    {local.items.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
                  </NativeSelect>
                  {local.can_pick && <Button type="button" variant="outline" size="sm" className="h-9 shrink-0" disabled={busy || !local.connected} onClick={() => void pickDirectory()}>{tr('workspaceChooseLocalFolder')}</Button>}
                </div>
                {selectedLocalItem && (
                  <p className="m-0 break-all text-[11px] text-muted-foreground">
                    {selectedLocalItem.location ? tr('workspaceLocalPath', { path: selectedLocalItem.location }) : tr('workspaceDefaultFolderManagedByTheAppStored')}
                  </p>
                )}
              </div>
              <div className="flex flex-col gap-1.5">
                <Label htmlFor={`local-perm-${agentId}`} className="text-xs">{tr('workspacePermissions')}</Label>
                <NativeSelect id={`local-perm-${agentId}`} aria-label={tr('workspaceWorkspacePermissions')} className="w-full" value={readOnly ? 'read' : 'write'} onChange={event => setReadOnly(event.target.value === 'read')} disabled={busy || !local.connected}>
                  <option value="read">{tr('uiReadOnly')}</option>
                  <option value="write">{tr('uiReadAndWrite')}</option>
                </NativeSelect>
              </div>
            </div>
            <div className="flex flex-wrap gap-x-5 gap-y-2 text-xs text-foreground">
              <label className="flex cursor-pointer items-center gap-2"><Checkbox checked={projectMemory} onCheckedChange={checked => setProjectMemory(Boolean(checked))} disabled={busy || !local.connected} /><span>{tr('workspaceAllowSpaceMemory')}</span></label>
              <label className="flex cursor-pointer items-center gap-2"><Checkbox checked={fileAccess} onCheckedChange={checked => setFileAccess(Boolean(checked))} disabled={busy || !local.connected || !local.file_access_available} /><span>{tr('workspaceAllowMyOtherDevicesToAccessThis')}</span></label>
            </div>
            {!local.file_access_available && <p className="m-0 text-xs text-muted-foreground">{local.hub_device_file_access === false ? tr('workspaceDeviceFileAccessIsDisabledOnThis') : !local.connected ? tr('workspaceConnectThisComputerToTheHubTo') : local.hub_device_file_access === true ? tr('workspaceDeviceFileAccessIsEnabledOnThe') : tr('workspaceUpdateTheDesktopAppToCheckWhether')}</p>}
            <p className="m-0 text-xs text-muted-foreground">{tr('workspaceChooseAFolderAndReviewFileMemory')}</p>
            <div className="flex flex-wrap gap-2">
              <Button size="sm" disabled={busy || !local.connected || !workspace} onClick={() => void authorize()}>{editingExistingGrant ? tr('workspaceUpdateFolderPermissions') : tr('workspaceGrantAccessToSelectedFolder')}</Button>
            </div>
            {!local.connected && <p className="m-0 text-xs text-muted-foreground">{tr('workspaceConnectingToTheLocalExecutionService')}</p>}
          </div>
        ) : !window.synbeatDesktop && (
          <p className="m-0 px-4 py-3.5 text-xs text-muted-foreground">{tr('workspaceOpenTheAppOnTheTargetComputer')}</p>
        )}
      </InsetGroup>
    </Section>
  )
}
