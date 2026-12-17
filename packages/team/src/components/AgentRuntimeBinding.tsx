import { useMessages } from '../messages.i18n'
import { useEffect, useRef, useState } from 'react'
import { RefreshCw } from 'lucide-react'
import type { AgentRuntimeBinding as Binding, NativeRuntimeConnection } from '@synbeat/types'
import { api, ApiError } from '../api'
import { NativeRuntimeSetup } from './NativeRuntimeSetup'
import { Alert, AlertDescription, AlertIcon } from './ui/alert'
import { Button } from './ui/button'
import { InsetGroup, Section, SettingRow } from './ui/detail-primitives'
import { NativeSelect } from './ui/native-select'

export function AgentRuntimeBinding({ agentId, onChanged }: { agentId: string; onChanged(): Promise<void> }) {
  const tr = useMessages()
  const [binding, setBinding] = useState<Binding | null>(null)
  const [connections, setConnections] = useState<NativeRuntimeConnection[]>([])
  const [choice, setChoice] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [refresh, setRefresh] = useState(0)
  const [nextCursor, setNextCursor] = useState<string | null>(null)
  const requestController = useRef<AbortController | null>(null)
  const generation = useRef(0)
  useEffect(() => {
    const controller = new AbortController(), current = ++generation.current
    requestController.current = controller
    setBinding(null); setConnections([]); setNextCursor(null); setBusy(false); setError('')
    void Promise.all([api.agentRuntimeBinding(agentId, controller.signal), api.nativeRuntimeConnections(controller.signal)]).then(([value, rows]) => {
      if (current !== generation.current) return
      setBinding(value); setConnections(rows.items); setNextCursor(rows.next_cursor || null); setChoice(value.access?.connectionId || '')
    }).catch(reason => {
      if (controller.signal.aborted) return
      setError(reason instanceof ApiError && reason.status === 404 ? tr('uiUpdateTheHubAndSyncTheAgent') : tr('uiCouldNotLoadTheExecutionSourceRefresh'))
    })
    return () => { generation.current++; controller.abort() }
  }, [agentId, refresh])
  const loadMore = async () => {
    if (!nextCursor || busy) return
    const current = generation.current, after = nextCursor
    setBusy(true); setError('')
    try {
      const rows = await api.nativeRuntimeConnections(requestController.current?.signal, after)
      if (current !== generation.current) return
      if (rows.next_cursor && rows.next_cursor <= after) throw new Error(tr('uiTheConnectionListChangedRefreshAndTry'))
      setConnections(old => [...old, ...rows.items.filter(row => !old.some(item => item.id === row.id))])
      setNextCursor(rows.next_cursor || null)
    } catch (reason) {
      if (current === generation.current) setError(reason instanceof Error ? reason.message : tr('uiCouldNotLoadMoreConnections'))
    } finally { if (current === generation.current) setBusy(false) }
  }
  const mutate = async (revoke = false) => {
    if (!binding || busy) return
    const current = generation.current
    setBusy(true); setError('')
    try {
      if (revoke && binding.access) await api.revokeNativeRuntimeConnection(binding.access.connectionId)
      else await api.setAgentRuntimeBinding(agentId, choice || null, binding.revision)
      if (current !== generation.current) return
      await onChanged(); setRefresh(value => value + 1)
    } catch (reason) {
      if (current === generation.current) setError(reason instanceof Error ? reason.message : tr('uiCouldNotSaveRefreshAndTryAgain'))
    } finally { if (current === generation.current) setBusy(false) }
  }
  const known = connections.some(row => row.id === choice)
  return (
    <Section
      title={tr('uiExecutionSource')}
      action={<Button type="button" variant="ghost" size="sm" disabled={busy} onClick={() => setRefresh(value => value + 1)}><RefreshCw className="size-3.5" />{tr('uiRefreshConnections')}</Button>}
    >
      {error && <Alert variant="destructive"><AlertIcon variant="destructive" /><AlertDescription className="text-xs">{error}</AlertDescription></Alert>}
      <InsetGroup>
        {binding && (
          <SettingRow
            align="start"
            label={binding.access ? tr('uiCurrentSourceLocalCodex') : tr('uiCurrentSourceManagedModel')}
            description={
              <div className="space-y-1">
                <p className="m-0">{binding.access
                  ? `${binding.connection?.host.name || tr('uiOriginalConnectionUnavailable')} · ${binding.connection?.status === 'revoked' ? tr('uiConnectionRevoked') : binding.connection?.host.online ? tr('uiDeviceOnline') : tr('uiDeviceOfflineOrUnavailable')}${tr('uiNativePermissionHelp')}`
                  : tr('uiTasksUseTheConfiguredRuntimeAndModel')}</p>
                {choice && <p className="m-0">{tr('uiThisUsesTheCodexAccountAndModel')}</p>}
                {binding.access && <p className="m-0">{tr('uiRevokingAConnectionAffectsEveryAgentUsing')}</p>}
              </div>
            }
            control={
              <div className="flex flex-wrap items-center gap-2">
                <NativeSelect aria-label={tr('uiChooseExecutionSource')} className="detail-action-select w-[210px] max-w-full text-xs" value={choice} disabled={busy} onChange={event => setChoice(event.target.value)}>
                  <option value="">{tr('uiManagedModelExistingProvider')}</option>
                  {choice && !known && <option value={choice}>{tr('uiOriginalConnectionUnavailable')}</option>}
                  {connections.map(row => <option key={row.id} value={row.id} disabled={row.status === 'revoked'}>Codex · {row.host.name} · {row.status === 'revoked' ? tr('uiRevoked') : row.host.online ? tr('uiDeviceOnline') : tr('uiDeviceOffline')}</option>)}
                </NativeSelect>
                <Button type="button" size="sm" disabled={busy || choice === (binding.access?.connectionId || '')} onClick={() => void mutate()}>{tr('uiSaveExecutionSource')}</Button>
                {binding.access && binding.connection?.status !== 'revoked' && <Button type="button" variant="outline" size="sm" disabled={busy} onClick={() => void mutate(true)}>{tr('uiRevokeConnection')}</Button>}
                {nextCursor && <Button type="button" variant="ghost" size="sm" disabled={busy} onClick={() => void loadMore()}>{tr('uiLoadMoreConnections')}</Button>}
              </div>
            }
          />
        )}
        <NativeRuntimeSetup embedded onRegistered={() => setRefresh(value => value + 1)} />
      </InsetGroup>
    </Section>
  )
}
