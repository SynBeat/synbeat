import { useMessages } from '../messages.i18n'
import { useEffect, useState } from 'react'
import { api } from '../api'
import { InsetGroup, Section, SettingRow } from './ui/detail-primitives'

/** Agent-owned capability, shared by all of this agent's conversations. */
export function AgentFollowupSettings({ agentId }: { agentId: string }) {
  const tr = useMessages()
  const [enabled, setEnabled] = useState<boolean | null>(null)
  const [busy, setBusy] = useState(false), [error, setError] = useState('')
  useEffect(() => {
    let disposed = false
    api.agentFollowupSettings(agentId).then(value => { if (!disposed) setEnabled(value.enabled) }, reason => { if (!disposed) setError(String(reason)) })
    return () => { disposed = true }
  }, [agentId])
  const toggle = async () => {
    if (enabled === null || busy) return
    setBusy(true); setError('')
    try { await api.configureFollowups(agentId, !enabled); setEnabled(!enabled) }
    catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)) }
    finally { setBusy(false) }
  }
  return (
    <Section title={tr('uiFollowUps')} testId="agent-followup-settings">
      <InsetGroup>
        <SettingRow
          label={tr('uiAllowProactiveFollowUps')}
          description={
            <>
              <span>{tr('uiTheAgentCanScheduleAOneTime')}</span>
              {error && <p role="alert" className="mt-1.5 mb-0 text-xs text-destructive">{error}</p>}
            </>
          }
          control={
            <label className="flex items-center gap-2 text-xs text-muted-foreground">
              <span>{enabled === null ? tr('uiLoadingAgentFollowupSettings') : enabled ? tr('uiEnabled') : tr('uiDisabled')}</span>
              <button
                type="button"
                role="switch"
                aria-label={tr('uiAllowProactiveFollowUps')}
                aria-checked={enabled === true}
                className="followup-switch"
                disabled={enabled === null || busy}
                onClick={() => void toggle()}
              >
                <span aria-hidden="true" />
              </button>
            </label>
          }
        />
      </InsetGroup>
    </Section>
  )
}
