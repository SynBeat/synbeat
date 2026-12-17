import { useMessages } from '../messages.i18n'
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { api } from '../api'
import { loadRoomMessageContext } from '../roomMessageContext'
import { roomRequest } from '../roomExecutionPresentation'
import { ChatMarkdown } from './chat/ChatMarkdown'
import { Button } from './ui/button'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from './ui/dialog'

export function RoomMessageContext({roomId,messageId,onClose}:{roomId:string;messageId:string;onClose:()=>void}) {
  const tr = useMessages()
  const [anchor,setAnchor] = useState(messageId)
  const [result,setResult] = useState<Awaited<ReturnType<typeof loadRoomMessageContext>> | null>(null)
  const [error,setError] = useState('')
  const selected = useRef<HTMLElement>(null)
  useEffect(()=>{
    const controller=new AbortController()
    setResult(null);setError('')
    void loadRoomMessageContext(api,roomId,anchor,controller.signal)
      .then(value=>{if(!controller.signal.aborted)setResult(value)})
      .catch(reason=>{if(!controller.signal.aborted)setError(reason instanceof Error?reason.message:String(reason))})
    return ()=>controller.abort()
  },[roomId,anchor])
  useLayoutEffect(()=>{selected.current?.scrollIntoView({block:'center'})},[result])
  const navigate=(id:string)=>{setResult(null);setError('');setAnchor(id)}
  const byId = new Map((result?.items || []).map(row=>[row.id!,row]))
  const messages = (result?.items || []).map(row=>roomRequest(row.id,byId) || row)
  return <Dialog open onOpenChange={open=>{if(!open)onClose()}}><DialogContent className="flex max-h-[85dvh] flex-col sm:max-w-[720px]">
    <DialogHeader><DialogTitle>{tr('workspaceMessageContext')}</DialogTitle><DialogDescription>{tr('workspaceViewTheOriginalMessageAndSurroundingHistory')}</DialogDescription></DialogHeader>
    {error?<p role="alert" className="text-sm text-destructive">{error}</p>:!result?<p role="status" className="text-sm text-muted-foreground">{tr('workspaceFindingMessage')}</p>:<div className="min-h-0 overflow-y-auto px-1">
      {result.hasOlder&&<Button variant="ghost" onClick={()=>navigate(result.items[0].id!)}>{tr('workspaceShowEarlierHistory')}</Button>}
      {messages.map(row=><article key={row.id} ref={row.id===anchor?selected:undefined} className={`my-3 rounded-lg border p-3 ${row.id===anchor?'border-primary bg-primary/5':'border-border'}`}>
        <div className="mb-2 flex flex-wrap items-center gap-2 text-xs text-muted-foreground"><strong>{row.user}</strong>{row.ts&&<time>{new Date(row.ts).toLocaleString()}</time>}{row.id===anchor&&<span>{tr('workspaceLocateMessage')}</span>}</div>
        {row.reply_to_message_id&&<button className="mb-2 text-xs text-primary" onClick={()=>navigate(row.reply_to_message_id!)}>{tr('workspaceViewReferencedMessage')}</button>}
        <div className="min-w-0 text-sm [overflow-wrap:anywhere]"><ChatMarkdown compact>{row.text || tr('workspaceNoTextContent')}</ChatMarkdown></div>
      </article>)}
      {result.hasNewer&&<Button variant="ghost" onClick={()=>navigate(result.items.at(-1)!.id!)}>{tr('workspaceShowLaterHistory')}</Button>}
    </div>}
  </DialogContent></Dialog>
}
