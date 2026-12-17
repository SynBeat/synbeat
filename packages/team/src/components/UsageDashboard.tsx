import { useMessages } from '../messages.i18n'
import { useEffect, useState } from 'react'
import { ArrowUpRight, BarChart3, LoaderCircle, RefreshCw, X } from 'lucide-react'
import { api, type Agent, type Identity, type OrganizationInfo, type UsageReport } from '../api'
import { shortTokens, tokenNumber, usageRange, type UsagePeriod } from '../usagePresentation'
import { cn } from '../lib/utils'
import { Alert, AlertDescription, AlertIcon } from './ui/alert'
import { Button } from './ui/button'
import { EmptyCard, InsetGroup, PageHeader, Section } from './ui/detail-primitives'
import { NativeSelect } from './ui/native-select'

export function UsageDashboard({ identity, initialAgentId }: { identity: Identity; initialAgentId?: string | null }) {
  const tr = useMessages()
  const [scope, setScope] = useState<'me' | 'organization'>('me'), [period, setPeriod] = useState<UsagePeriod>('month')
  const [organizations, setOrganizations] = useState<OrganizationInfo[]>([])
  const [reportOrg, setReportOrg] = useState('')
  useEffect(() => { let active = true; api.organizations().then(result => { if (active) setOrganizations(result.items.filter(o => ['owner', 'admin'].includes(o.role))) }).catch(() => undefined); return () => { active = false } }, [])
  const [agentId, setAgentId] = useState(initialAgentId || ''), [funding, setFunding] = useState('')
  const [report, setReport] = useState<UsageReport | null>(null), [agents, setAgents] = useState<Agent[]>([])
  const [loading, setLoading] = useState(true), [error, setError] = useState(''), [revision, setRevision] = useState(0)
  useEffect(() => { setAgentId(initialAgentId || ''); setScope('me') }, [initialAgentId])
  useEffect(() => { let disposed = false; void api.agents().then(data => { if (!disposed) setAgents(data.items) }).catch(() => undefined); return () => { disposed = true } }, [])
  useEffect(() => {
    let disposed = false
    setLoading(true); setError(''); setReport(null)
    void api.usageReport({ ...usageRange(period), scope, organization_context: scope === 'organization' ? reportOrg || undefined : undefined, agent_id: scope === 'me' ? agentId || undefined : undefined, funding: funding || undefined })
      .then(data => { if (!disposed) setReport(data) })
      .catch(reason => { if (!disposed) setError(reason instanceof Error ? reason.message : String(reason)) })
      .finally(() => { if (!disposed) setLoading(false) })
    return () => { disposed = true }
  }, [scope, reportOrg, period, agentId, funding, revision])
  const canSeeOrganization = organizations.length > 0 || ['owner', 'admin'].includes(identity.membership_role)
  const name = (id: string, fallback: string) => agents.find(agent => agent.id === id)?.name || fallback || (id ? tr('workspacePrivateOrRemovedAgent') : tr('workspaceNoLinkedAgent'))
  const summary = report?.summary
  const rows = scope === 'organization' ? report?.members.map(row => ({ ...row, label: row.name })) : report?.agents.map(row => ({ ...row, label: name(row.id, row.name) }))
  const maxDay = Math.max(1, ...(report?.daily.map(row => row.total) || []))

  return (
    <section data-testid="usage-dashboard" className="min-w-0 space-y-6">
      <PageHeader
        title={tr('workspaceModelUsage')}
        description={tr('workspaceSeeRecordedTokensByModelAndWork')}
        actions={
          <Button size="sm" variant="outline" aria-label={tr('workspaceRefreshUsage')} disabled={loading} onClick={() => setRevision(value => value + 1)}>
            <RefreshCw className={cn('size-3.5', loading && 'animate-spin')} />{tr('uiRefresh')}
          </Button>
        }
      />

      <div className="flex flex-wrap items-center gap-2">
        {canSeeOrganization && (
          <NativeSelect className="max-w-full" innerClassName="text-xs" aria-label={tr('workspaceUsageScope')} value={scope === 'organization' ? reportOrg || identity.organization_id : 'me'} onChange={event => { setReportOrg(event.target.value); setScope(event.target.value === 'me' ? 'me' : 'organization') }}>
            <option value="me">{tr('workspaceMyUsage')}</option>
            {(organizations.length ? organizations : [{ id: identity.organization_id, name: tr('workspaceOrganization') }]).map(o => <option key={o.id} value={o.id}>{o.name}{tr('usage')}</option>)}
          </NativeSelect>
        )}
        <NativeSelect innerClassName="text-xs" aria-label={tr('workspaceTimeRange')} value={period} onChange={event => setPeriod(event.target.value as UsagePeriod)}>
          <option value="month">{tr('workspaceThisMonth')}</option>
          <option value="7d">{tr('workspaceLast7Days')}</option>
          <option value="30d">{tr('workspaceLast30Days')}</option>
        </NativeSelect>
        <NativeSelect innerClassName="text-xs" aria-label={tr('workspaceModelServiceSource')} value={funding} onChange={event => setFunding(event.target.value)}>
          <option value="">{tr('workspaceAllModelServices')}</option>
          <option value="shared">{tr('workspaceSharedByOrganization')}</option>
          <option value="personal">{tr('workspacePersonalModelServices')}</option>
        </NativeSelect>
        {scope === 'me' && (
          <NativeSelect className="max-w-full" innerClassName="text-xs" aria-label={tr('workspaceFilterUsageByAgent')} value={agentId} onChange={event => setAgentId(event.target.value)}>
            <option value="">{tr('workspaceAllAgents')}</option>
            {agentId && !agents.some(agent => agent.id === agentId) && <option value={agentId}>{name(agentId, '')}</option>}
            {agents.map(agent => <option key={agent.id} value={agent.id}>{agent.name}</option>)}
          </NativeSelect>
        )}
      </div>

      {error ? (
        <Alert variant="destructive">
          <AlertIcon variant="destructive" />
          <AlertDescription className="flex items-center justify-between gap-2 text-xs">
            <span>{error}</span>
            <Button size="sm" variant="ghost" onClick={() => setRevision(value => value + 1)}>{tr('uiRetry')}</Button>
          </AlertDescription>
        </Alert>
      ) : loading ? (
        <InsetGroup padded>
          <div className="flex min-h-48 items-center justify-center gap-2 text-xs text-muted-foreground">
            <LoaderCircle className="size-4 animate-spin" />{tr('workspaceCalculatingUsage')}
          </div>
        </InsetGroup>
      ) : report && summary && (
        <>
          {scope === 'me' && agentId && (
            <div className="inline-flex items-center gap-1.5 rounded-lg border border-border bg-card px-2.5 py-1 text-xs text-muted-foreground">
              <span>{tr('workspaceViewing')}{name(agentId, '')}</span>
              <button type="button" className="rounded p-0.5 hover:bg-secondary hover:text-foreground" aria-label={tr('workspaceClearAgentFilter')} onClick={() => setAgentId('')}><X className="size-3.5" /></button>
            </div>
          )}

          <div className="grid grid-cols-2 gap-3 min-[1020px]:grid-cols-4">
            {[
              [period === 'month' ? tr('workspaceRecordedThisMonth') : period === '7d' ? tr('workspaceRecordedInTheLast7Days') : tr('workspaceRecordedInTheLast30Days'), summary.total, summary.reported + summary.partial],
              [tr('workspaceRecordedToday'), report.today.total, report.today.reported + report.today.partial],
              [tr('workspaceInputTokens'), summary.input, summary.input_reported],
              [tr('workspaceOutputTokens'), summary.output, summary.output_reported],
            ].map(([label, value, available]) => (
              <div key={String(label)} className="min-w-0 rounded-xl border border-border bg-card px-4 py-3.5">
                <p className="m-0 text-xs text-muted-foreground">{label}</p>
                <strong className="mt-2 block text-2xl font-semibold tracking-tight tabular-nums text-foreground" title={Number(available) > 0 ? tokenNumber(Number(value)) : tr('workspaceNoUsageReported')}>
                  {Number(available) > 0 ? shortTokens(Number(value)) : '—'}
                </strong>
              </div>
            ))}
          </div>

          <div className="flex flex-wrap gap-x-4 gap-y-1 px-0.5 text-xs text-muted-foreground">
            <span>{tr('workspaceCacheReads')} {summary.cache_read_reported ? tokenNumber(summary.cache_read) : summary.records ? tr('workspaceUnreported') : '—'}</span>
            <span>{tr('workspaceCacheWrites')} {summary.cache_write_reported ? tokenNumber(summary.cache_write) : summary.records ? tr('workspaceUnreported') : '—'}</span>
            <span>{tr('workspaceCacheIncludedInInput')}</span>
          </div>

          {summary.unknown + summary.partial > 0 && (
            <Alert variant="warning">
              <AlertIcon variant="warning" />
              <AlertDescription className="text-xs">
                {summary.unknown + summary.partial} {tr('workspaceIncompleteRecordsTotalsIncludeReportedUsageOnly')}{summary.active ? tr('workspaceRequestsInProgress', { count: summary.active }) : ''}。
              </AlertDescription>
            </Alert>
          )}

          {!summary.records ? (
            <EmptyCard
              icon={<BarChart3 />}
              title={tr('workspaceNoUsageRecordedForThisPeriod')}
              description={tr('workspaceUsageForSupportedModelsAppearsHereAfter')}
            />
          ) : (
            <>
              <Section title={tr('workspaceDailyUsage')} ariaLabel={tr('workspaceDailyUsageTrend')}>
                <InsetGroup padded>
                  <div className="relative flex h-36 items-end gap-1 overflow-x-auto pb-6">
                    <div aria-hidden="true" className="pointer-events-none absolute inset-x-0 top-0 bottom-6 flex flex-col justify-between">
                      <span className="border-t border-dashed border-border/70" />
                      <span className="border-t border-dashed border-border/70" />
                      <span className="border-t border-border/80" />
                    </div>
                    {report.daily.map((row, index) => (
                      <div key={row.id} className="relative z-[1] flex h-full min-w-1.5 flex-1 items-end justify-center">
                        <div
                          tabIndex={0}
                          role="img"
                          aria-label={`${row.id}：${row.reported + row.partial ? tr('workspaceRecordedTokens', { total: tokenNumber(row.total) }) : row.records ? tr('workspaceUsageUnreported') : tr('workspaceNoRequests')}${row.unknown + row.partial ? tr('workspaceSomeRecordsMissing') : ''}`}
                          title={`${row.id} · ${row.reported + row.partial ? `${tokenNumber(row.total)} Tokens` : row.records ? tr('workspaceUnreported') : tr('workspaceNoRequests')}`}
                          className="w-full max-w-8 rounded-t bg-foreground/60 outline-none transition-colors hover:bg-foreground/85 focus-visible:bg-foreground/85"
                          style={{ height: `${row.records ? Math.max(3, (row.total / maxDay) * 100) : 0}%` }}
                        />
                        <span className={cn('absolute -bottom-5 whitespace-nowrap text-[11px] tabular-nums text-muted-foreground', index === 0 ? 'left-0' : index === report.daily.length - 1 ? 'right-0' : 'left-1/2 -translate-x-1/2')}>
                          {index === 0 || index === report.daily.length - 1 || index % 7 === 0 ? row.id.slice(5) : ''}
                        </span>
                      </div>
                    ))}
                  </div>
                </InsetGroup>
              </Section>

              <div className="grid grid-cols-1 gap-6 min-[980px]:grid-cols-2">
                <Section title={tr('workspaceByModel')}>
                  <InsetGroup>
                    {report.models.length ? report.models.map(row => (
                      <div key={row.id} className="flex items-center justify-between gap-3 px-4 py-3">
                        <div className="min-w-0 flex-1">
                          <strong className="block break-words text-sm font-medium text-foreground">{row.model}</strong>
                          <span className="mt-0.5 block text-xs text-muted-foreground">{row.funding === 'shared' ? tr('workspaceSharedByOrganization') : tr('workspacePersonalModelServices')} · {row.records} {tr('workspaceRecords')}</span>
                        </div>
                        <span className="shrink-0 text-sm font-medium tabular-nums text-foreground" title={row.reported + row.partial ? tokenNumber(row.total) : tr('workspaceUnreported')}>
                          {row.reported + row.partial ? shortTokens(row.total) : tr('workspaceUnreported')}
                        </span>
                      </div>
                    )) : <p className="m-0 px-4 py-4 text-xs text-muted-foreground">{tr('workspaceNoModelBreakdownYet')}</p>}
                  </InsetGroup>
                </Section>

                <Section title={scope === 'organization' ? tr('workspaceByMember') : tr('workspaceByAgent')}>
                  <InsetGroup>
                    {rows?.length ? rows.map(row => (
                      <div key={row.id} className="flex items-center justify-between gap-3 px-4 py-3">
                        <span className="min-w-0 flex-1 break-words text-sm text-foreground">
                          {scope === 'me' && row.id ? (
                            <button type="button" className="cursor-pointer text-left font-medium hover:underline" onClick={() => setAgentId(row.id)}>{row.label}</button>
                          ) : <span className="font-medium">{row.label}</span>}
                        </span>
                        <span className="shrink-0 text-sm font-medium tabular-nums text-foreground" title={row.reported + row.partial ? tokenNumber(row.total) : tr('workspaceUnreported')}>
                          {row.reported + row.partial ? shortTokens(row.total) : tr('workspaceUnreported')}
                        </span>
                      </div>
                    )) : <p className="m-0 px-4 py-4 text-xs text-muted-foreground">{tr('workspaceNoDetailsYet')}</p>}
                  </InsetGroup>
                </Section>
              </div>
            </>
          )}

          <p className="m-0 px-0.5 text-xs leading-relaxed text-muted-foreground">
            {tr('workspaceTimeZone')}{report.timezone}{tr('workspaceOnlyRequestsAndRuntimeReportsSinceMetering')}{scope === 'organization' && tr('workspaceTheOrganizationViewShowsTotalsAndHides')}
          </p>
        </>
      )}
    </section>
  )
}

export function AgentUsageSummary({ agent, onOpen }: { agent: Agent; onOpen?: () => void }) {
  const tr = useMessages()
  const [report, setReport] = useState<UsageReport | null>(null), [error, setError] = useState(false)
  useEffect(() => { let disposed = false; setReport(null); setError(false); void api.usageReport({ ...usageRange('month'), agent_id: agent.id }).then(data => { if (!disposed) setReport(data) }).catch(() => { if (!disposed) setError(true) }); return () => { disposed = true } }, [agent.id])
  const summary = report?.summary
  return (
    <div className="flex items-center justify-between gap-3 border-y border-border/70 py-3">
      <div>
        <h3 className="m-0 text-xs font-medium text-foreground">{tr('workspaceMyUsageThisMonth')}</h3>
        <p className="m-0 mt-1 text-xs text-muted-foreground">
          {error ? tr('workspaceTemporarilyUnavailable') : !summary ? tr('uiLoadingArchivedRooms') : summary.reported + summary.partial > 0 ? `${tokenNumber(summary.total)} Tokens${summary.unknown + summary.partial ? ' ' + tr('workspacePartiallyRecorded') : ''}` : summary.records ? tr('workspaceNoUsageReportedYet') : tr('workspaceNoRecords')}
        </p>
      </div>
      {onOpen && <Button size="sm" variant="ghost" onClick={onOpen}>{tr('workspaceDetails')}<ArrowUpRight className="size-3.5" /></Button>}
    </div>
  )
}
