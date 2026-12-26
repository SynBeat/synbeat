import { localText } from '../language'
import { useMessages } from '../messages.i18n'
import { useEffect, useRef, useState } from 'react'
import { RefreshCw } from 'lucide-react'
import type { ExecutionDeviceList } from '@synbeat/types'
import { api } from '../api'
import { appendDeviceRoster } from '../deviceRoster'
import { mobileDeviceId } from '../mobileDeviceIdentity'
import { mobileDevicePlatform } from '../mobileNative'
import { Alert, AlertDescription, AlertIcon } from './ui/alert'
import { Button } from './ui/button'
import { InsetGroup, PageHeader, Section, SettingRow } from './ui/detail-primitives'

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

export function DevicesSettings({ agents, onAgent, pushedEvents = false }: { agents: Record<string, string>; onAgent: (id: string) => void; /** The Hub pushes events about the computers of this account. */ pushedEvents?: boolean }) {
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
    // The Hub says when a computer of this account is registered, replaced, revoked, or comes online or goes offline. Where it does, the timer
    // only covers a missed event; where it does not, the timer is the only way to learn of a change.
    const timer = setInterval(load, pushedEvents ? 60_000 : 10_000)
    const wake = (event: Event) => {
      const data = (event as CustomEvent<{ type?: string }>).detail
      if (data?.type === 'device.changed' || data?.type === 'hub.reconnected') load()
    }
    window.addEventListener('synbeat:hub-event', wake)
    return () => { controller.abort(); clearInterval(timer); window.removeEventListener('synbeat:hub-event', wake) }
  }, [revision, pushedEvents])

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
