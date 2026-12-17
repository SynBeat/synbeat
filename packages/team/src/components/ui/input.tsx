import * as React from 'react'
import { cn } from '@/lib/utils'

const Input = React.forwardRef<HTMLInputElement, React.ComponentProps<'input'>>(({ className, type, ...props }, ref) => {
  return <input type={type} className={cn('ui-field flex h-9 w-full rounded-[var(--radius-field)] border border-input bg-card/70 px-3 py-1 text-sm transition-[background-color,border-color,box-shadow] placeholder:text-muted-foreground hover:border-foreground/25 focus-visible:border-ring/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/15 disabled:cursor-not-allowed disabled:opacity-50', className)} ref={ref} {...props} />
})
Input.displayName = 'Input'

export { Input }
