import { useCallback, useLayoutEffect, useRef, useState } from 'react'

type ReadingPosition = { top: number; bottom: boolean; anchors?: { id: string; offset: number; runId?:string; role?:string }[] }
const BOTTOM_GAP = 48

/** Keep reading positions per conversation (and per private Agent session). */
export function useConversationScroll(key: string, ready: boolean, visible: boolean) {
  const scrollRef = useRef<HTMLDivElement>(null)
  const contentRef = useRef<HTMLDivElement>(null)
  const positions = useRef(new Map<string, ReadingPosition>())
  const [awayFromBottom, setAwayFromBottom] = useState(false)
  const jumpToBottom = useRef<() => void>(() => undefined)
  const jumpToRow = useRef<(id: string) => boolean>(() => false)
  const restoreReadingPosition = useRef<() => void>(() => undefined)

  useLayoutEffect(() => {
    const viewport = scrollRef.current
    setAwayFromBottom(false)
    if (!viewport || !key || !ready || !visible) return
    let position = positions.current.get(key) || { top: 0, bottom: true }
    let layoutHeight = viewport.clientHeight, contentHeight = viewport.scrollHeight
    const content=contentRef.current
    let readingSpace=0
    const setReadingSpace=(height:number)=>{
      readingSpace=Math.max(0,Math.ceil(height))
      if(content)content.style.paddingBottom=readingSpace?`${readingSpace}px`:''
    }
    const rows = () => Array.from(viewport.querySelectorAll<HTMLElement>('[data-message-id]'))
    const remember = () => {
      const top = viewport.getBoundingClientRect().top
      const bottom = top + viewport.clientHeight
      const anchors: NonNullable<ReadingPosition['anchors']> = []
      for (const row of rows()) {
        const rect = row.getBoundingClientRect()
        if (rect.bottom <= top) continue
        if (rect.top >= bottom) break
        if (row.dataset.messageId) anchors.push({ id: row.dataset.messageId, offset: rect.top - top,runId:row.dataset.runId,role:row.dataset.messageRole })
        if (anchors.length === 3) break
      }
      position = {
        top: viewport.scrollTop,
        bottom: readingSpace===0&&viewport.scrollHeight - viewport.clientHeight - viewport.scrollTop <= BOTTOM_GAP,
        anchors,
      }
      positions.current.set(key, position)
      setAwayFromBottom(!position.bottom)
    }
    const restore = () => {
      if (position.bottom) {setReadingSpace(0);viewport.scrollTop = viewport.scrollHeight}
      else {
        const currentRows = rows()
        let nextTop = position.top
        for (const { id, offset,runId,role } of position.anchors || []) {
          // SQL replaces a streamed row with its durable message ID. Only use
          // the run identity when unambiguous (steering can split one run).
          const replacements=runId?currentRows.filter(row=>row.dataset.runId===runId&&row.dataset.messageRole===role):[]
          const anchor = currentRows.find(row => row.dataset.messageId === id)??(replacements.length===1?replacements[0]:undefined)
          if (!anchor) continue
          const rect=anchor.getBoundingClientRect()
          // The previously read process content may now be folded away. Land
          // on this message's heading instead of applying an obsolete deep offset.
          const keptOffset=-offset>=rect.height?0:offset
          nextTop = viewport.scrollTop + rect.top - viewport.getBoundingClientRect().top - keptOffset
          break
        }
        // A shorter transcript can clamp scrollTop before observers run. Keep
        // only the blank space needed for the current reading anchor; the
        // process itself is still folded immediately.
        const naturalMax=viewport.scrollHeight-readingSpace-viewport.clientHeight
        setReadingSpace(nextTop-naturalMax)
        viewport.scrollTop = nextTop
      }
      layoutHeight = viewport.clientHeight
      contentHeight = viewport.scrollHeight
      remember()
    }
    restore()
    restoreReadingPosition.current = restore
    jumpToBottom.current = () => {
      setReadingSpace(0)
      viewport.scrollTop = viewport.scrollHeight
      remember()
    }
    jumpToRow.current = (id) => {
      const target = rows().find(row => row.dataset.messageId === id)
      if (!target) return false
      // Commit the new reading anchor synchronously. A smooth scroll can be
      // undone by the ResizeObserver when a workbench closes at the same time.
      viewport.scrollTop += target.getBoundingClientRect().top - viewport.getBoundingClientRect().top
        - Math.max(0, (viewport.clientHeight - target.getBoundingClientRect().height) / 2)
      remember()
      return true
    }
    // Resizing the composer or appending content can generate a native scroll
    // before ResizeObserver runs. Preserve the previous follow/reading intent.
    const onScroll = () => {
      if (layoutHeight !== viewport.clientHeight || contentHeight !== viewport.scrollHeight) restore()
      else {
        if(readingSpace)setReadingSpace(viewport.scrollTop-(viewport.scrollHeight-readingSpace-viewport.clientHeight))
        contentHeight=viewport.scrollHeight
        remember()
      }
    }
    viewport.addEventListener('scroll', onScroll, { passive: true })
    // User disclosures preserve the clicked heading, even when previously pinned
    // to the bottom. Streaming changes still follow the existing reading anchor.
    const disclose=(event:MouseEvent)=>{
      const summary=(event.target as Element).closest?.('summary') as HTMLElement|null
      if(!summary||!viewport.contains(summary))return
      const offset=summary.getBoundingClientRect().top-viewport.getBoundingClientRect().top
      position={...position,bottom:false}
      const pin=()=>{
        if(!summary.isConnected)return
        viewport.scrollTop+=summary.getBoundingClientRect().top-viewport.getBoundingClientRect().top-offset
        remember()
        position={...position,bottom:false};positions.current.set(key,position)
      }
      queueMicrotask(pin)
      requestAnimationFrame(pin)
    }
    viewport.addEventListener('click',disclose,true)
    // Images, streamed Markdown, and drawer/composer resizing can change layout
    // after the history request has finished. Follow only while pinned below.
    const observer = new ResizeObserver(restore)
    observer.observe(viewport)
    if (contentRef.current) observer.observe(contentRef.current)
    return () => {
      observer.disconnect()
      setReadingSpace(0)
      viewport.removeEventListener('scroll', onScroll)
      viewport.removeEventListener('click',disclose,true)
      jumpToBottom.current = () => undefined
      jumpToRow.current = () => false
      restoreReadingPosition.current = () => undefined
    }
  }, [key, ready, visible])

  const scrollToBottom = useCallback(() => jumpToBottom.current(), [])
  const scrollToMessage = useCallback((id: string) => jumpToRow.current(id), [])
  const preserveReadingPosition = useCallback(() => restoreReadingPosition.current(), [])
  return { scrollRef, contentRef, awayFromBottom, scrollToBottom, scrollToMessage, preserveReadingPosition }
}
