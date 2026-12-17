import { useMessages } from '../messages.i18n'
import { useEffect, useState } from 'react'
import { officialModelOutput } from '../officialModelOutput'
import { api, type LlmProvider, type OfficialModel } from '../api'
import { Alert, AlertDescription, AlertIcon } from './ui/alert'
import { Button } from './ui/button'
import { Checkbox } from './ui/checkbox'
import { InsetGroup, Section } from './ui/detail-primitives'
import { Input } from './ui/input'
import { Label } from './ui/label'
import { NativeSelect } from './ui/native-select'

export function OfficialModelSettings({ providers, canManage, organization, onSaved }: { organization?: string; providers: LlmProvider[]; canManage: boolean; onSaved?: () => void | Promise<void> }) {
  const tr = useMessages()
  const [state, setState] = useState<OfficialModel | null>(null)
  const [form, setForm] = useState({ provider_id: '', model: '', user_daily_requests: 100, org_daily_requests: 1000, concurrent_requests: 2, task_requests: 30, max_output_tokens: 8192 })
  const [selectedModels, setSelectedModels] = useState<string[]>([])
  const [error, setError] = useState(''), [busy, setBusy] = useState(false)
  useEffect(() => {
    let alive = true
    void api.officialModel(organization).then(value => {
      if (!alive) return
      setState(value)
      const record = value as unknown as Record<string, unknown>
      setForm(old => ({
        ...old,
        ...Object.fromEntries(Object.keys(old).filter(k => record[k] !== undefined).map(k => [k, record[k]])),
        max_output_tokens: officialModelOutput(value).outputTokens,
      }))
      setSelectedModels(value.registered_models?.length ? value.registered_models : value.model ? [value.model] : [])
    }).catch(e => { if (alive) setError(e.message) })
    return () => { alive = false }
  }, [organization])
  const shared = providers.filter(p => p.shared && p.enabled && p.api_key_set)
  const selectedProvider = shared.find(p => p.id === form.provider_id)
  const registeredModels = state?.registered_models ?? []
  const { outputCeiling, outputTokens } = officialModelOutput(state)
  const effectiveSelected = selectedProvider
    ? selectedProvider.models.filter(m => m === form.model || selectedModels.includes(m))
    : []
  const toggleModel = (model: string, checked: boolean) => {
    if (model === form.model) return
    setSelectedModels(old => checked ? [...new Set([...old, model])] : old.filter(m => m !== model))
  }
  const onProviderChange = (providerId: string) => {
    const provider = shared.find(p => p.id === providerId)
    const isCurrent = providerId && state?.provider_id === providerId
    const nextDefault = isCurrent && state?.model && provider?.models.includes(state.model)
      ? state.model
      : (provider?.models[0] ?? '')
    setForm(old => ({ ...old, provider_id: providerId, model: nextDefault }))
    setSelectedModels(isCurrent && registeredModels.length ? registeredModels : nextDefault ? [nextDefault] : [])
  }
  const onDefaultModelChange = (model: string) => {
    setForm(old => ({ ...old, model }))
    if (model) setSelectedModels(old => old.includes(model) ? old : [...old, model])
  }
  const save = async () => {
    setBusy(true); setError('')
    try {
      const models = form.model ? [...new Set([form.model, ...effectiveSelected])] : undefined
      const saved = await api.configureOfficialModel({ ...form, ...(models?.length ? { models } : {}), version: state?.version }, organization)
      setState(saved)
      setSelectedModels(saved.registered_models?.length ? saved.registered_models : saved.model ? [saved.model] : [])
      await onSaved?.()
    } catch (e) { setError(e instanceof Error ? e.message : tr('uiCouldNotSave')) }
    finally { setBusy(false) }
  }
  const extraModels = selectedProvider && state?.provider_id === selectedProvider.id
    ? selectedProvider.models.filter(m => !registeredModels.includes(m))
    : []
  return (
    <Section
      title={tr('workspaceSynBeatBetaModels')}
      description={tr('workspaceAvailableToTheWholeOrganizationQuotasReset', { limit: outputTokens })}
    >
      <InsetGroup>
        <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-3.5">
          <div className="min-w-0 flex-1">
            <div className="text-sm font-medium text-foreground">{tr('workspaceQuotaStatus')}</div>
            <p className="m-0 mt-0.5 text-xs text-muted-foreground">
              {state?.configured ? tr('workspaceRequestsTodayUsedRemaining', { used: state.used_requests, remaining: state.remaining_requests }) : state?.reason || tr('workspaceLoadingBetaModelSettings')}
            </p>
          </div>
          {state && (
            <span className={`shrink-0 rounded-full px-2.5 py-0.5 text-[11px] font-medium ${state.configured ? 'bg-emerald-500/10 text-emerald-700 dark:text-emerald-400' : 'bg-secondary text-muted-foreground'}`}>
              {state.configured ? tr('workspaceEnabled') : tr('workspaceNotConfigured')}
            </span>
          )}
        </div>
        {canManage && (
          <div className="space-y-4 px-4 py-4">
            <div className="space-y-2.5">
              <div className="grid grid-cols-1 gap-3.5 sm:grid-cols-2">
                <div className="flex flex-col gap-1.5">
                  <Label htmlFor="official-model-provider">{tr('workspaceDedicatedSharedBetaService')}</Label>
                  <NativeSelect id="official-model-provider" className="w-full" value={form.provider_id} onChange={e => onProviderChange(e.target.value)}>
                    <option value="">{tr('workspaceSelectAConfiguredDedicatedSharedService')}</option>
                    {shared.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
                  </NativeSelect>
                </div>
                <div className="flex flex-col gap-1.5">
                  <Label htmlFor="official-model-name">{tr('uiDefaultModel')}</Label>
                  <NativeSelect id="official-model-name" className="w-full" value={form.model} onChange={e => onDefaultModelChange(e.target.value)}>
                    <option value="">{tr('workspaceChooseAModel')}</option>
                    {selectedProvider?.models.map(m => <option key={m} value={m}>{m}</option>)}
                  </NativeSelect>
                </div>
              </div>
              {selectedProvider && selectedProvider.models.length > 0 && (
                <div className="space-y-1.5 rounded-lg border border-border/80 bg-muted/30 p-3">
                  <div className="flex items-center justify-between gap-2">
                    <Label className="text-xs font-medium text-foreground">{tr('workspaceModelsEligibleForBetaQuota')}</Label>
                    <span className="text-[11px] text-muted-foreground">{tr('workspaceSelected')} {effectiveSelected.length} / {selectedProvider.models.length}</span>
                  </div>
                  <div className="flex flex-wrap gap-x-4 gap-y-2 pt-0.5">
                    {selectedProvider.models.map(model => {
                      const isDefault = model === form.model
                      const checked = isDefault || effectiveSelected.includes(model)
                      const savedRegistered = state?.provider_id === selectedProvider.id && registeredModels.includes(model)
                      return (
                        <label key={model} className="flex cursor-pointer items-center gap-2 text-xs text-foreground">
                          <Checkbox checked={checked} disabled={isDefault} onCheckedChange={value => toggleModel(model, value === true)} />
                          <span className="font-mono text-xs">{model}</span>
                          {isDefault && <span className="rounded bg-secondary px-1.5 py-0.5 text-[10px] text-muted-foreground">{tr('workspaceDefault')}</span>}
                          {!savedRegistered && state?.provider_id === selectedProvider.id && (
                            <span className="rounded bg-amber-500/10 px-1.5 py-0.5 text-[10px] text-amber-700 dark:text-amber-400">{tr('workspaceNotEnrolled')}</span>
                          )}
                        </label>
                      )
                    })}
                  </div>
                </div>
              )}
              <p className="m-0 text-xs text-muted-foreground">{tr('workspaceCreateADedicatedSharedProviderFirstA')}{registeredModels.length > 0 && tr('workspaceEnrolledBetaModels', { models: registeredModels.join('、') })}</p>
              {extraModels.length > 0 && (
                <Alert variant="warning">
                  <AlertIcon variant="warning" />
                  <AlertDescription className="text-xs">
                    {tr('workspaceModelsOutsideTheBetaQuota2')}{extraModels.join('、')}{tr('workspaceAreUnavailableToRegularMembersSelectThem')}
                  </AlertDescription>
                </Alert>
              )}
            </div>
            <div className="grid grid-cols-1 gap-3.5 sm:grid-cols-2">
              {([['user_daily_requests', tr('workspaceDailyRequestsPerPerson')], ['org_daily_requests', tr('workspaceDailyRequestsPerOrganization')], ['concurrent_requests', tr('workspaceConcurrentRequestsPerPerson')], ['task_requests', tr('workspaceRequestsPerTask')]] as const).map(([key, label]) => (
                <div key={key} className="flex flex-col gap-1.5">
                  <Label htmlFor={`official-quota-${key}`}>{label}</Label>
                  <Input id={`official-quota-${key}`} type="number" min={1} max={key === 'concurrent_requests' ? 32 : 100000} value={form[key]} onChange={e => setForm(old => ({ ...old, [key]: Number(e.target.value) }))} />
                </div>
              ))}
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="official-quota-max_output_tokens">{tr('workspaceOutputTokensPerResponse')}</Label>
              <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
                <Input id="official-quota-max_output_tokens" className="sm:w-40" type="number" min={1024} max={outputCeiling} step={1024} value={form.max_output_tokens} onChange={e => setForm(old => ({ ...old, max_output_tokens: Number(e.target.value) }))} />
                <p className="m-0 min-w-0 flex-1 text-xs leading-relaxed text-muted-foreground">{tr('workspaceRange1024')}{outputCeiling}{tr('workspaceDefault8192ResponsesOverThisLimitEnd')}{outputCeiling < 32768 && tr('workspaceThisDeploymentAllowsUpTo', { limit: outputCeiling })}</p>
              </div>
            </div>
            <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
              <p className="m-0 min-w-0 flex-1 text-xs text-muted-foreground">{tr('workspaceChangesApplyToFutureInstallationsOfOfficial')}</p>
              <Button size="sm" disabled={busy || !form.provider_id || !form.model} onClick={() => void save()}>{busy ? tr('workspaceSaving') : tr('workspaceSaveBetaModelSettings')}</Button>
            </div>
            {error && <Alert variant="destructive"><AlertIcon variant="destructive" /><AlertDescription className="text-xs">{error}</AlertDescription></Alert>}
          </div>
        )}
        {!canManage && error && <div className="px-4 py-3"><Alert variant="destructive"><AlertIcon variant="destructive" /><AlertDescription className="text-xs">{error}</AlertDescription></Alert></div>}
      </InsetGroup>
    </Section>
  )
}
