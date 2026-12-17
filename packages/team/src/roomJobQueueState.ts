import { translator } from './messages.i18n'
import type { RoomAgentJob } from './api'

/** Queued work has no running model or sandbox yet. */
export function roomJobQueueState(job: Pick<RoomAgentJob,'status'|'attempt'|'progress'|'postgres'>, tr = translator('zh-CN')) {
  if(job.status==='retry_wait')return {label:tr('stateRetry'),description:tr('retryHelp')}
  if(job.status!=='queued')return undefined
  switch(job.progress.waiting_reason) {
    case 'device_offline':return {label:tr('stateOffline'),description:tr('offlineHelp')}
    case 'device_busy':return {label:tr('stateBusy'),description:tr('busyHelp')}
    case 'agent_busy':return {label:tr('stateQueued'),description:tr('previousHelp')}
    case 'capacity':return {label:tr('stateQueued'),description:tr('capacityHelp')}
    default:
      if(job.progress.startup?.phase==='preparing')return {label:tr('statePreparing'),description:tr('preparingHelp')}
      return {label:!job.postgres&&job.attempt>0?tr('stateRetry'):tr('stateQueued'),description:tr('queuedHelp')}
  }
}
