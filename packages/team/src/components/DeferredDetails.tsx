import { useState, type ReactNode } from 'react'

/** Mount costly optional content on first expansion, retaining edits afterwards. */
export function DeferredDetails({ summary, children, className = 'rounded-xl border border-border px-3 py-2' }: { summary: ReactNode; children: ReactNode; className?: string }) {
  const [opened, setOpened] = useState(false)
  return <details className={className} onToggle={event => { if (event.currentTarget.open) setOpened(true) }}>
    <summary className="cursor-pointer py-1 text-xs font-medium">{summary}</summary>
    {opened && children}
  </details>
}
