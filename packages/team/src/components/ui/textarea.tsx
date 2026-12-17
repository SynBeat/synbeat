import * as React from 'react'
import { cn } from '@/lib/utils'

const Textarea = React.forwardRef<HTMLTextAreaElement, React.ComponentProps<'textarea'>>(({ className, ...props }, ref) => {
  return <textarea className={cn('ui-field flex min-h-[60px] w-full rounded-[var(--radius-field)] border border-input bg-card/70 px-3 py-2 text-sm transition-[background-color,border-color,box-shadow] placeholder:text-muted-foreground hover:border-foreground/25 focus-visible:border-ring/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/15 disabled:cursor-not-allowed disabled:opacity-50', className)} ref={ref} {...props} />
})
Textarea.displayName = 'Textarea'

export { Textarea }
