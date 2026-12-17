import type { ReactNode } from 'react'
import { cn } from '../lib/utils'

export function ContactRow({ avatar, name, organization, selected, onClick }: {
  avatar: ReactNode; name: string; organization?: string | null; selected: boolean; onClick: () => void
}) {
  return <button type="button" aria-current={selected ? 'page' : undefined} onClick={onClick}
    className={cn('contact-row flex min-h-12 w-full cursor-pointer items-center gap-3 rounded-[10px] px-2.5 py-2 text-left transition-colors focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-ring',
      selected ? 'bg-[var(--row-active)] text-foreground' : 'hover:bg-[var(--row-hover)]')}>
    {avatar}
    <span className="min-w-0 flex-1">
      <span className={cn('block truncate text-sm leading-snug', selected ? 'font-semibold text-foreground' : 'font-medium text-foreground')}>{name}</span>
      {organization && <span className="block truncate text-xs text-muted-foreground">{organization}</span>}
    </span>
  </button>
}
