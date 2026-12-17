import { currentLanguage } from '../language'
import { useMessages } from '../messages.i18n'
import { useEffect, useRef, useState } from 'react'
import { LoaderCircle, Send } from 'lucide-react'
import { api, ApiError, type TaskMessage } from '../api'
import { Button } from './ui/button'
import { Textarea } from './ui/textarea'
import { ChatMarkdown } from './chat/ChatMarkdown'

/** Keyed by run at the call site so late requests and drafts cannot cross work. */
export function WorkDiscussion({ runId, title, revision, draft, onDraftChange }: { runId: string; title: string; revision: string; draft: string; onDraftChange: (value: string) => void }) {
  const tr = useMessages()
  const [messages, setMessages] = useState<TaskMessage[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [sending, setSending] = useState(false)
  const [before,setBefore]=useState<number|null>(null),[older,setOlder]=useState(false),[canPost,setCanPost]=useState(true),[refresh,setRefresh]=useState(0)
  const rows=useRef<TaskMessage[]>([]),sql=useRef(false),pending=useRef<{text:string;id:string}|undefined>(undefined),mounted=useRef(true),generation=useRef(0),olderAbort=useRef<AbortController|undefined>(undefined)
  const merge=(incoming:TaskMessage[])=>{
    const items=new Map([...rows.current,...incoming].map(message=>[message.id,message]))
    rows.current=[...items.values()].sort((a,b)=>(a.sequence??0)-(b.sequence??0))
    setMessages(rows.current)
  }
  useEffect(()=>{mounted.current=true;return()=>{mounted.current=false;olderAbort.current?.abort()}},[])
  useEffect(()=>{
    let timer:ReturnType<typeof setTimeout>|undefined
    const changed=(event:Event)=>{
      const data=(event as CustomEvent<{type?:string;run_id?:string}>).detail
      if(data?.type!=='hub.reconnected'&&!(data?.type==='work_item.message'&&data.run_id===runId))return
      clearTimeout(timer);timer=setTimeout(()=>setRefresh(value=>value+1),150)
    }
    window.addEventListener('synbeat:hub-event',changed)
    return()=>{clearTimeout(timer);window.removeEventListener('synbeat:hub-event',changed)}
  },[runId])
  useEffect(() => {
    generation.current++;olderAbort.current?.abort();setOlder(false)
    const abort=new AbortController()
    void (async()=>{
      let after=sql.current?rows.current.at(-1)?.sequence:undefined
      do{
        const result=await api.runMessages(runId,{after,signal:abort.signal})
        if(abort.signal.aborted)return
        sql.current=result.storage_backend==='postgres';setCanPost(result.can_post!==false)
        if(sql.current){merge(result.items);if(after===undefined)setBefore(result.next_before??null)}
        else{rows.current=result.items;setMessages(result.items)}
        after=result.next_after??undefined
      }while(after!==undefined)
      if(sql.current&&document.visibilityState!=='hidden')await api.markRunRead(runId,rows.current.at(-1)?.sequence??0)
      if(!abort.signal.aborted)setError('')
    })().catch(reason=>{
      if(abort.signal.aborted)return
      if(reason instanceof ApiError&&[401,403,404].includes(reason.status)){rows.current=[];setMessages([]);setBefore(null);setCanPost(false)}
      setError(reason instanceof Error?reason.message:tr('workspaceCouldNotLoadWorkDiscussion'))
    }).finally(()=>{if(!abort.signal.aborted)setLoading(false)})
    return()=>abort.abort()
  }, [runId, revision,refresh])
  const loadOlder=async()=>{
    if(before===null||older)return
    setOlder(true)
    const current=generation.current,abort=new AbortController();olderAbort.current=abort
    const active=()=>mounted.current&&!abort.signal.aborted&&generation.current===current
    try{const result=await api.runMessages(runId,{before,signal:abort.signal});if(active()){merge(result.items);setBefore(result.next_before??null)}}
    catch(reason){if(active())setError(reason instanceof Error?reason.message:tr('workspaceCouldNotLoadEarlierComments'))}
    finally{if(active())setOlder(false)}
  }
  const send = async () => {
    const text = draft.trim()
    if (!text || sending || !canPost) return
    setSending(true); setError('')
    if(pending.current?.text!==text)pending.current={text,id:crypto.randomUUID()}
    try {
      await api.postRunMessage(runId, text,pending.current.id)
      if(!mounted.current)return
      pending.current=undefined;setRefresh(value=>value+1)
      onDraftChange('')
    } catch (reason) { if(mounted.current)setError(reason instanceof Error ? reason.message : tr('workspaceCouldNotPostCommentTryAgain')) }
    finally { if(mounted.current)setSending(false) }
  }
  return <section aria-label={tr('workspaceWorkDiscussion')} className="space-y-4 py-3">
    {before!==null&&<Button variant="outline" size="sm" disabled={older} onClick={()=>void loadOlder()}>{older?tr('uiLoadingAgentDrawer'):tr('workspaceLoadEarlierComments')}</Button>}
    {loading ? <div role="status" className="flex items-center gap-2 text-xs text-muted-foreground"><LoaderCircle className="size-4 animate-spin" />{tr('workspaceLoadingDiscussion')}</div> : messages.length ? messages.map(message => <article key={message.id} className="rounded-xl border border-border bg-secondary/20 p-3"><div className="mb-2 flex flex-wrap items-center justify-between gap-2 text-[11px] text-muted-foreground"><strong>{message.user}</strong><span>{message.ts ? new Date(message.ts).toLocaleString(currentLanguage()) : ''}</span></div><ChatMarkdown>{message.text}</ChatMarkdown></article>) : <p className="py-3 text-xs text-muted-foreground">{tr('workspaceNoCommentsYetShareMaterialsOrFeedback')}</p>}
    <div className="space-y-2 rounded-xl border border-input bg-card p-3">
      <label htmlFor={`work-discussion-${runId}`} className="block text-xs font-medium">{tr('workspaceCommentOn', { name: title })}</label>
      <Textarea id={`work-discussion-${runId}`} value={draft} onChange={event => onDraftChange(event.target.value)} maxLength={2000} disabled={loading||sending||!canPost} placeholder={tr('workspaceAddMaterialsAgreementsOrFeedback')} rows={3} />
      <div className="flex flex-wrap items-center justify-between gap-2"><span className="text-[11px] text-muted-foreground">{canPost?tr('workspaceVisibleToParticipantsCommentsDoNotInstruct'):tr('workspaceThisDiscussionIsReadOnly')}</span><Button size="sm" onClick={() => void send()} disabled={loading || !draft.trim() || sending || !canPost}>{sending ? <LoaderCircle className="animate-spin" /> : <Send />}{tr('workspacePostComment')}</Button></div>
    </div>
    {error && <p role="alert" className="text-xs text-destructive">{error}<button type="button" className="ml-2 underline" onClick={()=>setRefresh(value=>value+1)}>{tr('uiReload')}</button></p>}
  </section>
}
