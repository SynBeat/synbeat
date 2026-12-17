import { localText } from '../../language'
import type { ComponentPropsWithoutRef, ReactNode, Ref } from 'react'
import { cn } from '@/lib/utils'
import { Button } from './button'

export type DetailMeasure = 'default' | 'market' | 'wide'

/** Shared entity header for Contacts and Market detail panes; shares horizontal axis with DetailPage. */
export function DetailHeader({
  leading,
  title,
  subtitle,
  actions,
  actionsClassName,
  backAction,
  measure = 'default',
  className,
}: {
  leading?: ReactNode
  title: ReactNode
  subtitle?: ReactNode
  actions?: ReactNode
  actionsClassName?: string
  backAction?: ReactNode
  measure?: DetailMeasure
  className?: string
}) {
  return (
    <header
      data-detail-measure={measure !== 'default' ? measure : undefined}
      className={cn('detail-header', className)}
    >
      {backAction}
      <div className="flex min-w-0 flex-1 items-center gap-3">
        {leading}
        <div className="min-w-0 flex-1">
          <h1 className="m-0 truncate text-xl font-semibold leading-snug tracking-[-0.02em] text-foreground">
            {title}
          </h1>
          {subtitle && (
            <p className="m-0 mt-0.5 truncate text-xs text-muted-foreground">
              {subtitle}
            </p>
          )}
        </div>
      </div>
      {actions && (
        <div className={cn('detail-actions flex shrink-0 flex-wrap items-center justify-end gap-2', actionsClassName)}>
          {actions}
        </div>
      )}
    </header>
  )
}

/** Centered detail/settings reading column with consistent horizontal gutter and section rhythm. */
export function DetailPage({
  measure = 'default',
  className,
  children,
  ...props
}: ComponentPropsWithoutRef<'div'> & { measure?: DetailMeasure }) {
  return (
    <div
      data-detail-measure={measure !== 'default' ? measure : undefined}
      className={cn('detail-page space-y-7', className)}
      {...props}
    >
      {children}
    </div>
  )
}

/** Settings tab top heading; hides duplicate h2 on mobile where the sticky back header displays the tab name. */
export function PageHeader({
  title,
  description,
  actions,
  hideTitleOnMobile = true,
  className,
}: {
  title: string
  description?: ReactNode
  actions?: ReactNode
  hideTitleOnMobile?: boolean
  className?: string
}) {
  const titleOnly = !description && !actions
  return (
    <div
      className={cn(
        'flex flex-wrap items-end justify-between gap-x-4 gap-y-3',
        hideTitleOnMobile && titleOnly && 'max-[760px]:hidden',
        className,
      )}
    >
      <div className={cn('min-w-0 flex-1', hideTitleOnMobile && !description && 'max-[760px]:hidden')}>
        <h2
          className={cn(
            'm-0 text-xl font-semibold leading-snug tracking-[-0.02em] text-foreground',
            hideTitleOnMobile && 'max-[760px]:hidden',
          )}
        >
          {title}
        </h2>
        {description && (
          <p className={cn('m-0 text-xs leading-relaxed text-muted-foreground', hideTitleOnMobile ? 'mt-1 max-[760px]:mt-0' : 'mt-1')}>
            {description}
          </p>
        )}
      </div>
      {actions && (
        <div className="detail-actions flex shrink-0 flex-wrap items-center justify-end gap-2 max-[760px]:w-full max-[760px]:justify-start">
          {actions}
        </div>
      )}
    </div>
  )
}

/** Section wrapper placing its title cleanly above an InsetGroup (never with a bottom underline). */
export function Section({
  title,
  titleId,
  count,
  description,
  action,
  headingRef,
  testId,
  ariaLabel,
  className,
  children,
}: {
  title?: string
  titleId?: string
  count?: number | string
  description?: ReactNode
  action?: ReactNode
  headingRef?: Ref<HTMLHeadingElement>
  testId?: string
  ariaLabel?: string
  className?: string
  children: ReactNode
}) {
  return (
    <section
      data-testid={testId}
      aria-label={ariaLabel}
      aria-labelledby={!ariaLabel && titleId ? titleId : undefined}
      className={cn('min-w-0 space-y-2.5', className)}
    >
      {(title || action) && (
        <div className="flex min-w-0 flex-wrap items-center justify-between gap-x-3 gap-y-1.5 px-0.5">
          <div className="flex min-w-0 items-center gap-2">
            {title && (
              <h3
                ref={headingRef}
                id={titleId}
                className="m-0 text-[13px] font-semibold leading-snug text-foreground/90"
              >
                {title}
              </h3>
            )}
            {count !== undefined && (
              <span className="inline-flex h-5 min-w-5 items-center justify-center rounded-md bg-secondary px-1.5 text-[11px] font-medium tabular-nums text-muted-foreground">
                {count}
              </span>
            )}
          </div>
          {action && <div className="flex shrink-0 items-center gap-2">{action}</div>}
        </div>
      )}
      {description && (
        <p className="m-0 px-0.5 text-xs leading-relaxed text-muted-foreground">
          {description}
        </p>
      )}
      {children}
    </section>
  )
}

type InsetGroupBaseProps = {
  divided?: boolean
  padded?: boolean
  className?: string
  children?: ReactNode
}

export type InsetGroupProps =
  | (InsetGroupBaseProps & { as?: 'div' } & ComponentPropsWithoutRef<'div'>)
  | (InsetGroupBaseProps & { as: 'ul' } & ComponentPropsWithoutRef<'ul'>)
  | (InsetGroupBaseProps & { as: 'dl' } & ComponentPropsWithoutRef<'dl'>)

/** Grouped inset card: hairline 1px border, flat card fill (zero drop shadow), optional internal hairlines. */
export function InsetGroup({
  as = 'div',
  divided,
  padded = false,
  className,
  children,
  ...props
}: InsetGroupProps) {
  const showDividers = divided ?? !padded
  const classes = cn(
    'detail-inset-group overflow-hidden rounded-xl border border-border bg-card',
    showDividers && 'divide-y divide-border/70',
    padded && 'space-y-4 p-4',
    className,
  )
  if (as === 'ul') {
    return <ul className={cn('m-0 list-none p-0', classes)} {...(props as ComponentPropsWithoutRef<'ul'>)}>{children}</ul>
  }
  if (as === 'dl') {
    return <dl className={cn('m-0', classes)} {...(props as ComponentPropsWithoutRef<'dl'>)}>{children}</dl>
  }
  return <div className={classes} {...(props as ComponentPropsWithoutRef<'div'>)}>{children}</div>
}

/** Standard horizontal preference/setting row inside an InsetGroup. */
export function SettingRow({
  label,
  labelId,
  description,
  control,
  align = 'center',
  className,
}: {
  label: ReactNode
  labelId?: string
  description?: ReactNode
  control?: ReactNode
  align?: 'center' | 'start'
  className?: string
}) {
  return (
    <div
      className={cn(
        'flex flex-wrap justify-between gap-x-6 gap-y-3 px-4 py-3.5 sm:flex-nowrap',
        align === 'center' ? 'items-center' : 'items-start',
        className,
      )}
    >
      <div className="min-w-0 flex-[1_1_11rem] space-y-0.5">
        <div id={labelId} className="text-sm font-medium leading-snug text-foreground">
          {label}
        </div>
        {description && (
          <div className="text-xs leading-relaxed text-muted-foreground">
            {description}
          </div>
        )}
      </div>
      {control && (
        <div className="detail-actions flex shrink-0 flex-wrap items-center justify-end gap-2">
          {control}
        </div>
      )}
    </div>
  )
}

/** Key-value row inside `<InsetGroup as="dl">`; use `multiline` for long prose such as system prompts. */
export function PropertyRow({
  label,
  value,
  multiline = false,
  className,
}: {
  label: ReactNode
  value: ReactNode
  multiline?: boolean
  className?: string
}) {
  if (multiline) {
    return (
      <div className={cn('flex flex-col gap-2 px-4 py-3.5', className)}>
        <dt className="text-xs font-medium text-muted-foreground">{label}</dt>
        <dd className="m-0 text-sm leading-relaxed text-foreground/90">{value}</dd>
      </div>
    )
  }
  return (
    <div className={cn('flex flex-wrap items-baseline justify-between gap-x-6 gap-y-1 px-4 py-3', className)}>
      <dt className="shrink-0 text-xs font-medium text-muted-foreground">{label}</dt>
      <dd className="m-0 min-w-0 text-right text-sm font-medium text-foreground [overflow-wrap:anywhere]">{value}</dd>
    </div>
  )
}

export interface SegmentedOption<T extends string> {
  value: T
  label: string
  icon?: ReactNode
}

/** Unified segmented control with consistent active weight, focus ring, and mobile 44px touch targets. */
export function SegmentedControl<T extends string>({
  value,
  onChange,
  options,
  ariaLabel,
  ariaLabelledBy,
  fullWidth = false,
  className,
}: {
  value: T
  onChange: (value: T) => void
  options: ReadonlyArray<SegmentedOption<T>>
  ariaLabel?: string
  ariaLabelledBy?: string
  fullWidth?: boolean
  className?: string
}) {
  return (
    <div
      role="group"
      aria-label={ariaLabel}
      aria-labelledby={ariaLabelledBy}
      className={cn(
        'detail-segments inline-flex items-stretch gap-0.5 rounded-[10px] bg-secondary p-1 dark:bg-detail-canvas/90 dark:ring-1 dark:ring-inset dark:ring-border',
        fullWidth && 'flex w-full',
        className,
      )}
    >
      {options.map(option => {
        const active = option.value === value
        return (
          <button
            key={option.value}
            type="button"
            aria-pressed={active}
            onClick={() => onChange(option.value)}
            className={cn(
              'inline-flex min-h-8 flex-1 cursor-pointer items-center justify-center gap-1.5 whitespace-nowrap rounded-[7px] px-3 py-1 text-xs transition-colors focus-visible:outline-2 focus-visible:outline-ring [&_svg]:size-3.5',
              active
                ? 'bg-card font-medium text-foreground shadow-xs dark:bg-accent'
                : 'font-normal text-muted-foreground hover:text-foreground',
            )}
          >
            {option.icon}
            <span>{option.label}</span>
          </button>
        )
      })}
    </div>
  )
}

export interface DangerZoneItem {
  label: string
  description?: string
  actionLabel: string
  ariaLabel?: string
  icon?: ReactNode
  disabled?: boolean
  onAction: () => void
}

/** Unified destructive action block rendered as a subtle destructive-bordered InsetGroup. */
export function DangerZone({
  title = localText("Destructive action", "危险操作"),
  items,
  className,
}: {
  title?: string
  items: DangerZoneItem[]
  className?: string
}) {
  return (
    <Section title={title} className={className}>
      <InsetGroup className="border-destructive/20">
        {items.map(item => (
          <SettingRow
            key={item.label + item.actionLabel}
            label={item.label}
            description={item.description}
            control={
              <Button
                type="button"
                variant="outline"
                size="sm"
                aria-label={item.ariaLabel}
                disabled={item.disabled}
                className="border-destructive/25 text-destructive hover:bg-destructive/10 hover:text-destructive"
                onClick={item.onAction}
              >
                {item.icon}
                {item.actionLabel}
              </Button>
            }
          />
        ))}
      </InsetGroup>
    </Section>
  )
}

/** Dashed-border empty state inside a detail or settings section. */
export function EmptyCard({
  icon,
  title,
  description,
  action,
  className,
}: {
  icon?: ReactNode
  title?: string
  description: ReactNode
  action?: ReactNode
  className?: string
}) {
  return (
    <div
      className={cn(
        'flex flex-col items-center justify-center gap-2 rounded-xl border border-dashed border-border bg-card/60 px-6 py-8 text-center',
        className,
      )}
    >
      {icon && <div className="text-muted-foreground/60 [&_svg]:size-6">{icon}</div>}
      {title && <h3 className="m-0 text-sm font-medium text-foreground">{title}</h3>}
      <p className="m-0 max-w-sm text-xs leading-relaxed text-muted-foreground">{description}</p>
      {action && <div className="mt-2">{action}</div>}
    </div>
  )
}
