import { useMessages } from '../messages.i18n'
import type { RoomExecutionPermissions } from '@synbeat/types'
import { useEffect, useState } from 'react'
import { api, type RoomCloudSettings } from '../api'
import { NativeSelect } from './ui/native-select'
import { Button } from './ui/button'


function localizedLabels(tr: ReturnType<typeof useMessages>) {
  const modes = {
    request: tr('requestPermission'),
    full: tr('fullPermission'),
  }
  return { modes }
}

function RoomPermissionFields({value:permissions,onChange,networkAvailable}:{
  value:RoomExecutionPermissions; onChange:(value:RoomExecutionPermissions)=>void; networkAvailable:boolean
}) {
  const tr = useMessages()
  const { modes } = localizedLabels(tr)
  return <div className="grid gap-2 text-xs">
    <label className="grid gap-1.5"><span className="font-medium text-foreground">{tr('uiGroupWorkspacePermissions')}</span>
      <NativeSelect value={permissions.read_only?'read':permissions.permission_mode} className="w-full" onChange={event=>{
        const mode=event.target.value
        if(mode==='read')onChange({read_only:true,permission_mode:'request',network_enabled:false})
        else if(mode==='request'||mode==='full')onChange({read_only:false,permission_mode:mode,network_enabled:networkAvailable})
      }}>
        {permissions.read_only && <option value="read">{tr('uiReadFilesOnly')}</option>}
        {Object.entries(modes).map(([id,label])=><option key={id} value={id}>{label}</option>)}
      </NativeSelect>
    </label>
    {!permissions.read_only && <p className="m-0 leading-relaxed text-muted-foreground">{tr('uiReadWriteAndRunCommandsInThe')}{!networkAvailable?tr('uiPublicInternetAccessIsDisabledOnThe'):permissions.permission_mode==='full'?tr('uiPublicInternetAccessAndAuthorizedMCPCalls'):tr('uiPublicInternetAccessAndAuthorizedMCPCallsRoomPermissionFields')} {tr('uiTheOwnerMustConfigureAndAuthorizeMCP')}</p>}
  </div>
}

export function RoomAgentExecutionSettings({ roomId, agentId, onChanged }: { roomId: string; agentId: string; onChanged: () => void }) {
  const tr = useMessages()
  const { modes } = localizedLabels(tr)
  const [settings, setSettings] = useState<RoomCloudSettings | null>(null)
  const [original, setOriginal] = useState<RoomCloudSettings | null>(null)
  const [saved, setSaved] = useState('')
  const [revision, reload] = useState(0)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  useEffect(() => {
    const controller = new AbortController()
    setSettings(null)
    void api.roomCloudSettings(roomId, agentId, controller.signal).then(current => {
      if (!controller.signal.aborted) { setSettings(current); setOriginal(current); setSaved('') }
    }).catch(reason => { if (!controller.signal.aborted) setError(reason instanceof Error ? reason.message : tr('uiCouldNotLoadPermissions')) })
    return () => controller.abort()
  }, [roomId, agentId, revision])

  const save = async (enabled: boolean) => {
    if (!settings?.can_configure || busy) return
    setBusy(true)
    setError('')
    try {
      const next = await api.saveRoomCloudSettings(roomId, agentId, {
        version: settings.version, member_grant_id: settings.member_grant_id, enabled, read_only: settings.read_only,
        permission_mode: settings.permission_mode, network_enabled: !settings.read_only && Boolean(settings.network_available),
      })
      setSettings(next)
      setOriginal(next)
      setSaved(enabled ? tr('uiAuthorizationSaved') : tr('uiAuthorizationRevoked'))
      onChanged()
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : tr('uiCouldNotSavePermissions'))
      reload(value => value + 1)
    } finally { setBusy(false) }
  }

  const changed = settings?.read_only !== original?.read_only || settings?.permission_mode !== original?.permission_mode || settings?.network_enabled !== original?.network_enabled
    || Boolean(settings&&!settings.read_only&&settings.network_available&&!settings.network_enabled)
  return <section className="space-y-3 rounded-xl border border-border bg-card p-3.5 text-xs" aria-label={tr('uiGroupExecutionPermissions')}>
    <div className="flex items-center justify-between gap-2">
      <h3 className="m-0 text-sm font-semibold text-foreground">{tr('uiGroupExecutionPermissions')}</h3>
      {settings && <span className={`shrink-0 rounded-full px-2 py-0.5 text-[11px] font-medium ${settings.ready ? 'bg-emerald-500/10 text-emerald-700 dark:text-emerald-400' : 'bg-secondary text-muted-foreground'}`}>{settings.ready ? tr('uiAuthorizedCloudExecution') : tr('uiAwaitingOwnerAuthorization')}{settings.ready && !settings.available ? tr('uiServiceUnavailable') : ''}</span>}
    </div>
    {error && <p role="alert" className="m-0 text-destructive">{error} <button type="button" className="underline" onClick={() => { setError(''); reload(value => value + 1) }}>{tr('uiRefresh')}</button></p>}
    {!settings && !error && <p role="status" className="m-0 text-muted-foreground">{tr('uiLoadingPermissions')}</p>}
    {settings && <>
      {settings.can_configure ? <fieldset disabled={busy} className="space-y-2.5" onChange={() => setSaved('')}>
        <legend className="sr-only">{tr('uiExecutionScope')}</legend>
        <RoomPermissionFields value={{...settings,network_enabled:Boolean(settings.network_enabled)}} networkAvailable={Boolean(settings.network_available)}
          onChange={value=>{if(value)setSettings({...settings,...value})}} />
        {!settings.model_configured && <p className="m-0 text-muted-foreground">{tr('uiConfigureAModelInAgentSettingsFirst')}</p>}
        {settings.enabled && <p className="m-0 leading-relaxed text-muted-foreground">{tr('uiNewApprovalRulesApplyToFutureRequests')}</p>}
        <div className="flex flex-wrap items-center gap-2 pt-0.5">
          <Button type="button" size="sm" disabled={!settings.model_configured || (settings.ready && !changed)} onClick={() => void save(true)}>{busy ? tr('uiSaving') : settings.ready ? tr('uiSavePermissions') : tr('uiAuthorizeGroupExecution')}</Button>
          {settings.enabled && <Button type="button" size="sm" variant="outline" onClick={() => void save(false)}>{tr('uiRevokeAuthorization')}</Button>}
          {saved && <span role="status" className="text-xs text-muted-foreground">{saved}</span>}
        </div>
      </fieldset> : <p className="m-0 leading-relaxed text-muted-foreground">{settings.read_only ? tr('uiReadOnlyWorkspace') : modes[settings.permission_mode]} · {settings.network_enabled ? tr('uiAllowNetworkAccess') : tr('uiDisableNetworkAccess')}{tr('uiManagedByTheAgentOwner')}</p>}
    </>}
  </section>
}
