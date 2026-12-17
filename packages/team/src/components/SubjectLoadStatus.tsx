import { useMessages } from '../messages.i18n'
import { Button } from './ui/button'

export function SubjectLoadStatus({ errors, busy, onRetry }: { errors: string[]; busy: boolean; onRetry: () => void }) {
  const tr = useMessages()
  if (!errors.length) return null
  return <section role="status" data-testid="subject-load-status" className="mx-3 my-2 shrink-0 rounded-xl border border-destructive/20 bg-destructive/5 p-3 text-xs">
    <div className="flex items-center justify-between gap-2"><span>{tr('partialList')}</span><Button variant="ghost" size="sm" className="min-h-11 shrink-0" disabled={busy} onClick={onRetry}>{busy ? tr('syncing') : tr('resync')}</Button></div>
    <details className="mt-1"><summary className="cursor-pointer py-1 text-muted-foreground">{tr('reason')}</summary><ul className="mt-1 max-h-36 list-none space-y-1 overflow-y-auto break-words text-destructive">{errors.map(error => <li key={error}>{error}</li>)}</ul></details>
  </section>
}
