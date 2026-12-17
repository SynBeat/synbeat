import { localText, currentLanguage } from '../language'
import { memoryContext, memoryBlocks, memoryEntryText, formatMemoryEntry } from '@synbeat/types'
import { useState } from 'react'
import { FileText, Pencil, Plus, Trash2 } from 'lucide-react'
import { Button } from './ui/button'
import { Textarea } from './ui/textarea'
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from './ui/dialog'

/** Markdown is retained as the source of truth; editing never drops headings,
 * code blocks or legacy paragraphs to force them into a new storage schema. */
export function memoryEntries(content: string): string[] {
  return memoryBlocks(content).filter(block => block.kind === 'entry').map(block => block.text)
}
export function MemoryEntries({ value, onChange, readOnly, disabled }: { value: string; onChange(value: string): void; readOnly?: boolean; disabled?: boolean }) {
  const blocks = memoryBlocks(value), [editing, setEditing] = useState<number | null>(null), [draft, setDraft] = useState('')
  const save = () => { const next = blocks.map(block => block.text); if (editing === -1) next.push(formatMemoryEntry(draft)); else if (editing !== null) next[editing] = formatMemoryEntry(draft); onChange(next.filter(Boolean).join('\n\n') + '\n'); setEditing(null) }
  return <>
    <div className="space-y-2">{blocks.map((block, index) => block.kind !== 'entry' ? <p key={index} className={block.kind === 'heading' ? 'mb-1 mt-3 text-xs font-semibold' : 'text-[11px] text-muted-foreground'}>{block.text.replace(/^#{1,6}\s*/, '').replace(/^>\s*/, '')}</p> : <div key={index} className="group flex items-start gap-2 rounded-xl border border-border/70 bg-background px-3 py-2.5"><FileText className="mt-0.5 size-3.5 shrink-0 text-muted-foreground/60" /><p className="min-w-0 flex-1 whitespace-pre-wrap break-words text-xs leading-relaxed">{memoryContext(memoryEntryText(block.text))}</p>{!readOnly && <div className="flex shrink-0 gap-0.5"><button type="button" disabled={disabled} aria-label={(currentLanguage() === 'en' ? `Edit memory ${index + 1}` : `编辑记忆 ${index + 1}`)} className="rounded p-1 text-muted-foreground hover:bg-secondary hover:text-foreground" onClick={() => { setDraft(memoryEntryText(block.text)); setEditing(index) }}><Pencil className="size-3" /></button><button type="button" disabled={disabled} aria-label={(currentLanguage() === 'en' ? `Remove memory ${index + 1}` : `移除记忆 ${index + 1}`)} className="rounded p-1 text-muted-foreground hover:bg-destructive/10 hover:text-destructive" onClick={() => onChange(blocks.filter((_, i) => i !== index).map(item => item.text).join('\n\n') + '\n')}><Trash2 className="size-3" /></button></div>}</div>)}{!blocks.some(block => block.kind === 'entry') && <div className="rounded-xl border border-dashed border-border px-4 py-8 text-center text-xs text-muted-foreground">{localText("No memories yet", "还没有记忆")}</div>}</div>
    {!readOnly && <Button variant="outline" size="sm" className="mt-3 w-full" disabled={disabled} onClick={() => { setDraft(''); setEditing(-1) }}><Plus />{localText("Add a memory", "添加一条记忆")}</Button>}
    <Dialog open={editing !== null} onOpenChange={open => { if (!open) setEditing(null) }}><DialogContent className="sm:max-w-[460px]"><DialogHeader><DialogTitle>{editing === -1 ? localText("Add memory", "添加记忆") : localText("Edit memory", "编辑记忆")}</DialogTitle></DialogHeader><Textarea autoFocus aria-label={localText("Memory contents", "记忆内容")} className="min-h-[120px] text-sm leading-relaxed" value={draft} onChange={event => setDraft(event.target.value)} maxLength={64000} placeholder={localText("Enter a preference, agreement, or lesson. You can include paragraphs and code…", "一条完整的偏好、约定或经验；可以换行、分段或加入代码…")} /><DialogFooter><Button variant="secondary" onClick={() => setEditing(null)}>{localText("Cancel", "取消")}</Button><Button disabled={!draft.trim()} onClick={save}>{localText("Confirm", "确定")}</Button></DialogFooter></DialogContent></Dialog>
  </>
}
