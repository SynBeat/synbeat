import { useMessages } from '../messages.i18n'
import { useState } from 'react'
import { TEXT_SIZES, readTextSize, saveTextSize, type TextSize } from '../textSize'
import { InsetGroup, Section, SegmentedControl, SettingRow } from './ui/detail-primitives'

export function TextSizeRow() {
  const tr = useMessages()
  const [size, setSize] = useState<TextSize>(readTextSize)
  return (
    <SettingRow
      label={tr('size')}
      labelId="text-size-title"
      description={tr('sizeHelp')}
      control={
        <SegmentedControl
          ariaLabel={tr('size')}
          value={size}
          onChange={next => { setSize(next); saveTextSize(next) }}
          options={TEXT_SIZES.map(item => ({ value: item.id, label: tr(item.id) }))}
        />
      }
    />
  )
}

export function TextSizePreview() {
  const tr = useMessages()
  return (
    <Section title={tr('preview')}>
      <div className="space-y-3 rounded-xl border border-border bg-card p-5" aria-label={tr('sizePreview')}>
        <div className="w-fit max-w-full rounded-2xl rounded-tl-sm bg-muted px-3.5 py-2.5 text-[13px] leading-relaxed text-foreground">{tr('previewOne')}</div>
        <div className="ml-auto w-fit max-w-full rounded-2xl rounded-tr-sm bg-[var(--own-message)] px-3.5 py-2.5 text-[13px] leading-relaxed text-foreground">{tr('previewTwo')}</div>
      </div>
    </Section>
  )
}

export function TextSizeSettings() {
  return (
    <div className="space-y-7">
      <InsetGroup>
        <TextSizeRow />
      </InsetGroup>
      <TextSizePreview />
    </div>
  )
}
