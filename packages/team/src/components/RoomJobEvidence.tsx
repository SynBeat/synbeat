import { useMessages } from '../messages.i18n'
import { ChatMarkdown } from './chat/ChatMarkdown'
import type { RoomAgentJob } from '../api'
import { isLiveRoomJob } from '../roomWorkbench'
import type { RoomJobContext } from '../roomJobPresentation'
import { roomJobBlocks } from '../agentTurnPresentation'
import { ProcessSteps } from './chat/ProcessSteps'

export function RoomJobContextDetails({ job, context, onJumpToMessage, onSelectWork, canJumpToMessage }: {
  job: RoomAgentJob; context: RoomJobContext
  onJumpToMessage?: (id: string) => void; onSelectWork?: () => void; canJumpToMessage?: (id: string) => boolean
}) {
  const tr = useMessages()
  const result = context.result && (context.result.length > 1600 ? `${context.result.slice(0, 1600)}…` : context.result)
  return <div className="space-y-4 pb-2 text-xs leading-relaxed">
    <section aria-label={tr('workspaceTaskRequirements')}>
      <div className="mb-1.5 flex items-center justify-between gap-2">
        <h4 className="font-medium text-foreground">{tr('workspaceTaskRequirements')}</h4>
        <div className="flex shrink-0 gap-3 text-[11px]">
          {onSelectWork && <button type="button" className="hover:text-foreground hover:underline" onClick={onSelectWork}>{tr('viewWork')}</button>}
          {onJumpToMessage && context.request && (canJumpToMessage?.(job.message_id) ?? true) && <button type="button" className="hover:text-foreground hover:underline" onClick={() => onJumpToMessage(job.message_id)}>{tr('workspaceOriginalMessage')}</button>}
        </div>
      </div>
      <p className="max-h-44 overflow-y-auto whitespace-pre-wrap [overflow-wrap:anywhere]">{context.request || tr('workspaceTheOriginalMessageIsUnavailableAndNo')}</p>
    </section>
    <section aria-label={tr('workspaceRunResult')}>
      <div className="mb-1.5 flex items-center justify-between gap-2">
        <h4 className="font-medium text-foreground">{job.status === 'completed' ? tr('workspaceResultExcerpt') : tr('workspaceExistingReply')}</h4>
        {onJumpToMessage && context.resultMessageId && (canJumpToMessage?.(context.resultMessageId) ?? true) && <button type="button" className="shrink-0 text-[11px] hover:text-foreground hover:underline" onClick={() => onJumpToMessage(context.resultMessageId!)}>{tr('workspaceViewFullReply')}</button>}
      </div>
      <p data-testid="job-result-excerpt" className="max-h-52 overflow-y-auto whitespace-pre-wrap [overflow-wrap:anywhere]">{result || (job.status === 'completed' ? tr('workspaceNoFinalReplyIsLinkedToThis') : job.error || (isLiveRoomJob(job) ? tr('workspaceNoFinalReplyYet') : tr('workspaceNoReplyRecorded')))}</p>
    </section>
  </div>
}

export function RoomJobEvents({ job }: { job: RoomAgentJob }) {
  return <div className="space-y-1.5"><ProcessSteps blocks={roomJobBlocks(job)} running={isLiveRoomJob(job)} renderBlock={block=>block.kind==='text'?<div className="min-w-0 py-1 text-xs"><ChatMarkdown>{block.text}</ChatMarkdown></div>:null}/></div>
}
