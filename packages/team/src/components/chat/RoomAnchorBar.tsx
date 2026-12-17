import { localText, currentLanguage } from '../../language'
import { useEffect, useState } from 'react'
import { Megaphone, Pencil, Pin, X } from 'lucide-react'
import { cn } from '@/lib/utils'
import type { Room } from '@/api'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { Textarea } from '@/components/ui/textarea'

/** The single knowledge anchor above a room chat: announcement first, latest
 * pinned message otherwise, expanding into the full anchor panel. */
export function RoomAnchorBar({ room, pinnedMessages, canManage, onEditAnnouncement, onUnpin, onJump }: {
  room: Room
  pinnedMessages: Array<{ id: string; user: string; text: string }>
  canManage: boolean
  onEditAnnouncement: (text: string) => Promise<void>
  onUnpin: (messageId: string) => Promise<void>
  onJump: (messageId: string) => void
}) {
  const [panelOpen, setPanelOpen] = useState(false)
  const [editOpen, setEditOpen] = useState(false)
  const [draft, setDraft] = useState('')
  const [busy, setBusy] = useState(false)
  const announcement = room.announcement || null

  useEffect(() => { setDraft(announcement || '') }, [announcement, editOpen])

  if (!announcement && !pinnedMessages.length) return null

  const latestPin = pinnedMessages[0]
  const summary = (text: string) => (text.length > 60 ? `${text.slice(0, 60)}…` : text).replace(/\s+/g, ' ').trim()

  const save = async () => {
    if (busy) return
    setBusy(true)
    try {
      await onEditAnnouncement(draft.trim())
      setEditOpen(false)
      setPanelOpen(false)
    } finally { setBusy(false) }
  }

  return <>
    <div data-testid="room-anchor-bar" className="-mx-[2px] mb-[2px] flex items-center gap-2 rounded-xl border border-border bg-card/95 px-3 py-[9px] shadow-[0_2px_10px_-6px_rgb(15_23_42/0.12)] backdrop-blur-[10px]">
      <Popover open={panelOpen} onOpenChange={setPanelOpen}>
        <PopoverTrigger asChild>
          <button type="button" className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 text-left">
            <span className={cn('grid size-[26px] shrink-0 place-items-center rounded-[8px]', announcement ? 'bg-primary/10 text-primary' : 'bg-accent text-muted-foreground')}>
              {announcement ? <Megaphone className="size-[13px]" /> : <Pin className="size-[13px]" />}
            </span>
            <span className="min-w-0 flex-1 truncate text-[11px] leading-[1.5] text-muted-foreground">
              {announcement
                ? <><b className="mr-1 font-[620] text-foreground">{localText("Group announcement", "群公告")}</b>{summary(announcement)}</>
                : <><b className="mr-1 font-[620] text-foreground">{localText("Pinned", "置顶")}</b>{latestPin ? `${latestPin.user}：${summary(latestPin.text)}` : ''}</>
              }
            </span>
            <span className="shrink-0 text-[10px] text-muted-foreground/70">{pinnedMessages.length > 0 ? (currentLanguage() === 'en' ? `Pinned: ${pinnedMessages.length} · ` : `${pinnedMessages.length} 条置顶 · `) : ''}{localText("View", "查看")}</span>
          </button>
        </PopoverTrigger>
        <PopoverContent side="bottom" align="start" sideOffset={6} className="w-[340px] p-3">
          <div className="flex items-center justify-between">
            <strong className="text-xs font-[620]">{localText("Group highlights", "群知识锚点")}</strong>
            {canManage && <button type="button" className="flex cursor-pointer items-center gap-1 rounded-md bg-transparent px-1.5 py-1 text-[10px] text-primary transition-colors hover:bg-primary/10" onClick={() => { setDraft(announcement || ''); setEditOpen(true) }}><Pencil className="size-3" />{announcement ? localText("Edit announcement", "编辑公告") : localText("Set announcement", "设置公告")}</button>}
          </div>
          {announcement
            ? <div className="mt-2 rounded-lg border border-primary/20 bg-primary/[0.04] p-2.5">
              <p className="m-0 text-[11px] leading-[1.6] whitespace-pre-wrap text-foreground">{announcement}</p>
              {room.announced_by && <p className="m-0 mt-1.5 text-[9px] text-muted-foreground/70">{room.announced_by} · {room.announced_at ? new Date(room.announced_at).toLocaleString(currentLanguage()) : ''}</p>}
            </div>
            : <p className="m-0 mt-2 rounded-lg bg-secondary/60 px-2.5 py-2 text-[10px] text-muted-foreground/70">{localText("No announcement yet", "还没有群公告")}{canManage ? localText(". Select Set announcement at the top right to publish one.", "，点击右上角「设置公告」发布。") : localText(". Ask a group admin to publish one.", "，可请群管理员发布。")}</p>}
          <div className="mt-2.5">
            <div className="flex items-center justify-between px-0.5"><span className="text-[10px] font-[600] text-muted-foreground">{localText("Pinned messages (", "置顶消息（")}{pinnedMessages.length}）</span></div>
            <div className="mt-1 flex max-h-[240px] flex-col gap-1 overflow-y-auto">
              {pinnedMessages.length ? pinnedMessages.map((message) => (
                <div key={message.id} className="group flex items-start gap-2 rounded-lg bg-secondary/60 px-2 py-1.5">
                  <Pin className="mt-[3px] size-3 shrink-0 text-primary/70" />
                  <button type="button" className="min-w-0 flex-1 cursor-pointer text-left" onClick={() => { setPanelOpen(false); if (message.id) onJump(message.id) }}>
                    <b className="mr-1 text-[10px] font-[600] text-muted-foreground">{message.user}</b>
                    <span className="text-[10px] leading-[1.5] text-foreground/90">{summary(message.text)}</span>
                  </button>
                  {canManage && message.id && <button type="button" title={localText("Unpin", "取消置顶")} className="mt-[1px] hidden cursor-pointer rounded-md p-1 text-muted-foreground/60 transition-colors hover:bg-destructive/10 hover:text-destructive group-hover:block [&_svg]:size-3" onClick={() => void onUnpin(message.id!)}><X /></button>}
                </div>
              )) : <p className="px-2 py-2 text-center text-[10px] text-muted-foreground/70">{localText("No pinned messages", "还没有置顶消息")}{canManage ? localText(". Hover over a message to pin it.", "，可在消息上悬停后置顶。") : ''}</p>}
            </div>
          </div>
        </PopoverContent>
      </Popover>
    </div>
    <Dialog open={editOpen} onOpenChange={setEditOpen}>
      <DialogContent className="max-w-[460px]">
        <DialogHeader>
          <DialogTitle className="text-sm">{localText("Group announcement", "群公告")}</DialogTitle>
          <DialogDescription className="text-[11px]">{localText("All members are notified on first publication. Later edits appear only in this group. Clear the text and save to remove the announcement.", "首次发布会通知所有群成员，之后的修改只在群里留痕。留空并保存即可清除公告。")}</DialogDescription>
        </DialogHeader>
        <Textarea className="min-h-[140px] text-xs leading-relaxed" value={draft} onChange={(event) => setDraft(event.target.value)} placeholder={localText("e.g. Release review next Wednesday at 10:00. Please prepare in advance.", "例如：下周三 10:00 发布评审，请各负责人提前准备。")} maxLength={2000} />
        <div className="flex items-center justify-between"><small className="text-[9px] text-muted-foreground/70">{draft.length}/2000</small></div>
        <DialogFooter>
          <Button variant="ghost" size="sm" disabled={busy} onClick={() => setEditOpen(false)}>{localText("Cancel", "取消")}</Button>
          <Button size="sm" disabled={busy} onClick={() => void save()}>{localText("Save announcement", "保存公告")}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  </>
}
