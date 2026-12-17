import { localText } from '../language'
import { useMessages } from '../messages.i18n'
import { useCallback, useEffect, useState } from 'react'
import { RefreshCw } from 'lucide-react'
import { api, type RuntimeAdministrationEvent } from '../api'
import { RunRecords, type ConversationFilter, type RunNavigation } from './RunRecords'
import { Alert, AlertDescription, AlertIcon } from './ui/alert'
import { Button } from './ui/button'
import { InsetGroup, PageHeader, Section, SegmentedControl } from './ui/detail-primitives'

const states = { get pending() { return localText("Waiting", "等待中") }, get processing() { return localText("Delivering", "投递中") }, get delivered() { return localText("Delivered", "已投递") }, get failed() { return localText("Retrying", "重试中") }, get dead_letter() { return localText("Dead letter", "死信") } }
const shortDate = (value: string) => new Date(value).toLocaleString()

export function RuntimeAdministration({ organization, navigate, initialConversation }: { organization: string; navigate: RunNavigation; initialConversation?: ConversationFilter }) {
  const tr = useMessages()
  const [tab, setTab] = useState<'runs' | 'system' | 'audit'>('runs')
  const [revision, setRevision] = useState(0)
  const [overview, setOverview] = useState<Awaited<ReturnType<typeof api.runtimeAdministration>>>()
  const [outbox, setOutbox] = useState<Awaited<ReturnType<typeof api.runtimeAdministrationDeliveries>>>()
  const [events, setEvents] = useState<RuntimeAdministrationEvent[]>([])
  const [cursor, setCursor] = useState<string | null>(null)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)

  const refresh = useCallback(async (signal?: AbortSignal) => {
    if (tab === 'audit') {
      const audit = await api.runtimeAdministrationEvents(undefined, signal)
      if (!signal?.aborted) { setEvents(audit.items); setCursor(audit.next_cursor) }
    } else if (tab === 'system') {
      const [next, deliveries] = await Promise.all([api.runtimeAdministration(signal), api.runtimeAdministrationDeliveries(signal)])
      if (!signal?.aborted) { setOverview(next); setOutbox(deliveries) }
    }
  }, [tab])
  useEffect(() => {
    if (tab === 'runs') return
    const controller = new AbortController()
    void refresh(controller.signal).catch(reason => { if (!controller.signal.aborted) setError(String(reason.message || reason)) })
    return () => controller.abort()
  }, [refresh, tab])

  async function action(work: () => Promise<void>) {
    setBusy(true); setError('')
    try { await work() }
    catch (reason) { setError(reason instanceof Error ? reason.message : tr('workspaceCouldNotUpdateRuntimeRecords')) }
    finally { setBusy(false) }
  }

  return (
    <div className="space-y-6">
      <PageHeader
        title={tr('runtime')}
        description={tr('workspaceInspectTaskRunsSystemEventDeliveryAnd')}
        actions={
          <Button type="button" variant="outline" size="sm" disabled={busy} onClick={() => tab === 'runs' ? setRevision(v => v + 1) : void action(() => refresh())}>
            <RefreshCw className="size-3.5" />{tr('uiRefresh')}
          </Button>
        }
      />

      <nav aria-label={tr('workspaceAdministrationCategories')}>
        <SegmentedControl
          ariaLabel={tr('workspaceAdministrationCategories')}
          value={tab}
          onChange={next => { setTab(next); setError('') }}
          options={[
            { value: 'runs', label: tr('workspaceRunHistory2') },
            { value: 'system', label: tr('workspaceSystemEvents') },
            { value: 'audit', label: tr('workspaceAuditLog') },
          ]}
        />
      </nav>

      {tab === 'runs' && <RunRecords initialConversation={initialConversation} organization={organization} revision={revision} navigate={navigate} />}

      {error && (
        <Alert variant="destructive">
          <AlertIcon variant="destructive" />
          <AlertDescription className="text-xs">{error}</AlertDescription>
        </Alert>
      )}

      {tab === 'system' && !overview && !error && (
        <InsetGroup padded><p className="m-0 text-xs text-muted-foreground">{tr('workspaceLoadingRunHistory')}</p></InsetGroup>
      )}

      {tab === 'system' && overview && (
        <Section title={tr('workspaceRunStatusAndAlerts')}>
          <InsetGroup>
            <div className="flex flex-wrap gap-6 px-4 py-3.5 text-sm">
              <span>{tr('uiRunningWorkbenchPanel')} <strong className="ml-1 font-semibold tabular-nums">{overview.running_count}</strong></span>
              <span>{tr('workspaceFailedOrInterruptedInTheLast24')} <strong className="ml-1 font-semibold tabular-nums">{overview.recent_failure_count}</strong></span>
            </div>
            {overview.alerts.map(alert => (
              <div key={alert.id} className="flex flex-wrap items-center justify-between gap-3 px-4 py-3 text-xs">
                <span className="min-w-0 flex-1 text-foreground">{alert.message} {alert.code && <span className="text-muted-foreground">{alert.code}</span>}</span>
                {alert.status === 'open' ? (
                  <Button type="button" variant="outline" size="sm" disabled={busy} onClick={() => void action(async () => { await api.acknowledgeRuntimeAdministrationAlert(alert.id); await refresh() })}>{tr('workspaceAcknowledgeAlert')}</Button>
                ) : <span className="rounded-md bg-secondary px-2 py-0.5 text-[11px] text-muted-foreground">{tr('workspaceAcknowledged')}</span>}
              </div>
            ))}
          </InsetGroup>
        </Section>
      )}

      {tab === 'system' && outbox && (
        <Section title={tr('workspaceExternalEventDelivery')}>
          <InsetGroup>
            <div className="flex flex-wrap gap-3 px-4 py-3 text-xs text-muted-foreground">
              {Object.entries(outbox.counts).map(([status, count]) => (
                <span key={status} className="rounded-md bg-secondary px-2 py-1 text-foreground/90 tabular-nums">
                  {states[status as keyof typeof states]} {count}
                </span>
              ))}
            </div>
            {outbox.items.map(item => (
              <div key={item.id} className="flex flex-wrap items-center justify-between gap-3 px-4 py-3 text-xs">
                <span className="text-foreground">{item.action} · {states[item.status]} · {item.attempts} {tr('workspaceCalls')}</span>
                {['failed', 'dead_letter'].includes(item.status) && (
                  <Button type="button" variant="outline" size="sm" disabled={busy} onClick={() => void action(async () => { await api.requeueRuntimeAdministrationDelivery(item.id); await refresh() })}>{tr('workspaceRequeue')}</Button>
                )}
              </div>
            ))}
          </InsetGroup>
        </Section>
      )}

      {tab === 'audit' && (
        <Section title={tr('workspaceAuditLog')}>
          <InsetGroup>
            {events.length === 0 && <p className="m-0 px-4 py-4 text-xs text-muted-foreground">{tr('workspaceNoEvents')}</p>}
            {events.map(event => (
              <div key={event.id} className="space-y-1 px-4 py-3 text-xs">
                <div className="flex flex-wrap items-baseline justify-between gap-x-3">
                  <span className="font-medium text-foreground">{event.action} · {event.actor_user}</span>
                  <span className="tabular-nums text-muted-foreground">{shortDate(event.ts)}</span>
                </div>
                <div className="break-all text-muted-foreground">{event.object_type} · {event.object_id}</div>
              </div>
            ))}
          </InsetGroup>
          {cursor && (
            <Button type="button" variant="outline" size="sm" disabled={busy} onClick={() => void action(async () => {
              const page = await api.runtimeAdministrationEvents(cursor)
              setEvents(items => [...items, ...page.items])
              setCursor(page.next_cursor)
            })}>{tr('workspaceMoreAuditEntries')}</Button>
          )}
        </Section>
      )}
    </div>
  )
}
