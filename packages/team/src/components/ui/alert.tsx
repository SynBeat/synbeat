import * as React from 'react'
import { cva, type VariantProps } from 'class-variance-authority'
import { AlertTriangle, CheckCircle2, Info, XCircle } from 'lucide-react'
import { cn } from '@/lib/utils'

const alertVariants = cva(
  'relative w-full rounded-xl border px-4 py-3.5 text-sm grid gap-1 [&>svg]:absolute [&>svg]:left-4 [&>svg]:top-4 [&>svg]:size-4 [&>svg~*]:pl-7',
  {
    variants: {
      variant: {
        default: 'bg-card text-foreground',
        destructive:
          'border-red-500/20 bg-red-500/[0.06] text-red-700 dark:border-red-400/20 dark:bg-red-400/[0.06] dark:text-red-300 [&>svg]:text-red-500',
        warning:
          'border-amber-500/20 bg-amber-500/[0.06] text-amber-800 dark:border-amber-400/20 dark:bg-amber-400/[0.06] dark:text-amber-300 [&>svg]:text-amber-500',
        success:
          'border-emerald-500/20 bg-emerald-500/[0.06] text-emerald-800 dark:border-emerald-400/20 dark:bg-emerald-400/[0.06] dark:text-emerald-300 [&>svg]:text-emerald-500',
        info: 'border-sky-500/20 bg-sky-500/[0.06] text-sky-800 dark:border-sky-400/20 dark:bg-sky-400/[0.06] dark:text-sky-300 [&>svg]:text-sky-500',
      },
    },
    defaultVariants: { variant: 'default' },
  },
)

const Alert = React.forwardRef<
  HTMLDivElement,
  React.HTMLAttributes<HTMLDivElement> & VariantProps<typeof alertVariants>
>(({ className, variant, ...props }, ref) => (
  <div ref={ref} role="alert" className={cn(alertVariants({ variant }), className)} {...props} />
))
Alert.displayName = 'Alert'

function AlertIcon({ variant }: { variant?: VariantProps<typeof alertVariants>['variant'] }) {
  switch (variant) {
    case 'destructive': return <XCircle />
    case 'warning': return <AlertTriangle />
    case 'success': return <CheckCircle2 />
    case 'info': return <Info />
    default: return <Info />
  }
}

const AlertTitle = React.forwardRef<HTMLParagraphElement, React.HTMLAttributes<HTMLHeadingElement>>(
  ({ className, ...props }, ref) => (
    <h5 ref={ref} className={cn('mb-1 font-medium leading-none tracking-tight', className)} {...props} />
  ),
)
AlertTitle.displayName = 'AlertTitle'

const AlertDescription = React.forwardRef<HTMLParagraphElement, React.HTMLAttributes<HTMLParagraphElement>>(
  ({ className, ...props }, ref) => (
    <div ref={ref} className={cn('text-sm [&_p]:leading-relaxed', className)} {...props} />
  ),
)
AlertDescription.displayName = 'AlertDescription'

export { Alert, AlertIcon, AlertTitle, AlertDescription }
