import { useMessages } from '../messages.i18n'
import { useEffect, useState } from 'react'
import { Button } from './ui/button'

interface State { enabled: boolean; connected: boolean }
export function GroupExecutionControl({ roomId, agentId, name, execution, onChanged }: { roomId: string; agentId: string; name: string; execution?: { kind: string; state: string; location: string }; onChanged(): void }) {
  const tr = useMessages()
  const [state, setState] = useState<State>(), [busy, setBusy] = useState(false), [error, setError] = useState('')
  const base = `/api/desktop/group/rooms/${encodeURIComponent(roomId)}/agents/${encodeURIComponent(agentId)}`
  const call = async (body?: unknown) => {
    const response = await fetch(`synbeat://team${base}`, body === undefined ? {} : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
    const value = await response.json()
    if (!response.ok) throw new Error(value.detail || tr('uiOperationFailed'))
    return value as State
  }
  useEffect(() => {
    setState(undefined); setError('')
    let alive = true
    const load = () => { void call().then(value => { if (alive) { setState(value); setError('') } }).catch(reason => { if (alive) setError(reason.message) }) }
    load(); const timer = setInterval(load, 2500)
    return () => { alive = false; clearInterval(timer) }
  }, [base])
  if (!window.synbeatDesktop) return null
  const configure = async () => {
    setBusy(true); setError('')
    try { await call({ enabled: !state?.enabled, name }); setState(await call()); onChanged() }
    catch (reason) { setError(reason instanceof Error ? reason.message : tr('uiOperationFailed')) }
    finally { setBusy(false) }
  }
  const local = execution?.kind === 'desktop' || state?.enabled
  const status = execution?.state === 'offline' ? tr('uiDeviceOfflineWaitingForItToReconnect') : execution?.state === 'unavailable' ? tr('uiAuthorizationRequiredAgain') : execution?.state === 'working' ? tr('uiWorking') : local && state?.connected ? tr('uiConnected') : execution?.kind === 'server' ? tr('uiConfigured') : tr('uiNotReady')
  return <div className="mt-2 w-full rounded-lg border border-border p-2" data-testid="group-execution-control" data-agent-id={agentId}>
    <div className="flex items-center justify-between gap-2"><span className="text-[10px] text-muted-foreground">{local ? `${tr('uiLocal')}${execution?.location || tr('uiThisComputer')}` : execution?.kind === 'server' ? tr('uiCloudExecution') : tr('uiExecutionEnvironment')} · {status}</span><Button size="sm" variant="secondary" disabled={busy || !state || (!state.enabled && !state.connected)} onClick={() => void configure()}>{state?.enabled ? tr('uiDisableLocalExecution') : tr('uiRunLocally')}</Button></div>
    <p className="mb-0 mt-2 text-[10px] leading-relaxed text-muted-foreground">{local ? tr('uiGroupWorkRunsOnTheAuthorizedComputer') : tr('uiGroupWorkWillRunOnThisComputer')} {tr('uiExecutionWillFollowTheServerConfigurationWithout')}</p>
    {error && <p className="m-0 mt-2 text-[10px] text-destructive" role="alert">{error}</p>}
  </div>
}
