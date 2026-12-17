import * as React from 'react'
import { ChevronDown } from 'lucide-react'
import { cn } from '@/lib/utils'

interface NativeSelectProps extends React.ComponentProps<'select'> {
  innerClassName?: string
}

/**
 * Styled wrapper around a native <select> so every dropdown in the app shares
 * the same modern look (rounded field + chevron) without losing native a11y
 * and the simple value/onChange contract.
 */
const NativeSelect = React.forwardRef<HTMLSelectElement, NativeSelectProps>(({ className, innerClassName, children, ...props }, ref) => (
  <div className={cn('relative inline-flex h-9 min-h-9', className)}>
    <select
      ref={ref}
      className={cn(
        'ui-field h-full w-full appearance-none rounded-[var(--radius-field)] border border-input bg-card pl-3 pr-9 text-sm text-foreground transition-[background-color,border-color,box-shadow] hover:border-foreground/25 focus-visible:border-ring/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/15 disabled:cursor-not-allowed disabled:opacity-50 [&>option]:bg-popover [&>option]:text-popover-foreground',
        innerClassName,
      )}
      {...props}
    >
      {children}
    </select>
    <ChevronDown className="pointer-events-none absolute right-2.5 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
  </div>
))
NativeSelect.displayName = 'NativeSelect'

export { NativeSelect }
