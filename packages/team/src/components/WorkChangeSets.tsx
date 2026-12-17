import { localText } from '../language'
import { useMessages } from '../messages.i18n'
import {useCallback,useEffect,useRef,useState} from 'react'
import type {WorkflowDeliveryFile} from '@synbeat/types'
import {api,downloadChangeSetFile,type WorkChangeSet} from '../api'
import {Button} from './ui/button'
import {Input} from './ui/input'
import {Textarea} from './ui/textarea'

const labels:Record<string,string>={get pending_review() { return localText("Awaiting review", "等待审核") },get rejected() { return localText("Returned", "已打回") },get applying() { return localText("Merge incomplete", "合入未完成") },get merged() { return localText("Merged", "已合入") },get rolling_back() { return localText("Rollback incomplete", "回滚未完成") },get rolled_back() { return localText("Rolled back", "已回滚") }}
export function WorkChangeSets({work,run,files}:{work:string;run:string;files:Array<WorkflowDeliveryFile&{source:string}>}){
  const tr = useMessages()
  const [items,setItems]=useState<WorkChangeSet[]>([]),[canReview,setCanReview]=useState(false),[before,setBefore]=useState<string|null>(null)
  const [selected,setSelected]=useState<Record<string,string>>({}),[deletion,setDeletion]=useState(''),[summary,setSummary]=useState(''),[reasons,setReasons]=useState<Record<string,string>>({})
  const [busy,setBusy]=useState(false),[loading,setLoading]=useState(true),[error,setError]=useState('')
  const live=useRef(true),pending=useRef<AbortController|null>(null),retry=useRef<{key:string;id:string}|null>(null),working=useRef(false)
  const load=useCallback(async(cursor?:string)=>{
    pending.current?.abort();const controller=new AbortController();pending.current=controller;setLoading(true)
    try{
      const result=await api.workChangeSets(work,cursor,controller.signal)
      if(controller.signal.aborted||!live.current)return
      setItems(old=>cursor?[...old,...result.items.filter(item=>!old.some(v=>v.id===item.id))]:result.items);setCanReview(result.can_review);setBefore(result.next_before)
    }catch(reason){if(!controller.signal.aborted&&live.current){setError(reason instanceof Error?reason.message:tr('workspaceCouldNotLoadChangeSets'));setCanReview(false);setItems([])}}
    finally{if(!controller.signal.aborted&&live.current)setLoading(false)}
  },[work])
  useEffect(()=>{
    live.current=true;void load();let timer:ReturnType<typeof setTimeout>|undefined
    const listener=(event:Event)=>{const detail=(event as CustomEvent).detail;if(detail?.type==='hub.reconnected'||detail?.type==='change_set.changed'&&detail.run_id===run){clearTimeout(timer);timer=setTimeout(()=>void load(),150)}}
    window.addEventListener('synbeat:hub-event',listener)
    return()=>{live.current=false;pending.current?.abort();clearTimeout(timer);window.removeEventListener('synbeat:hub-event',listener)}
  },[load,run])
  const act=async(action:()=>Promise<unknown>)=>{
    if(working.current)return;working.current=true;setBusy(true);setError('')
    try{await action();if(live.current)await load()}
    catch(reason){if(live.current){setError(reason instanceof Error?reason.message:tr('workspaceActionFailedTryAgain'));await load()}}
    finally{working.current=false;if(live.current)setBusy(false)}
  }
  const collect=()=>act(async()=>{
    const input={summary,files:[...Object.entries(selected).map(([id,path])=>({delivery_file_id:id as string|null,target_path:path})),...(deletion.trim()?[{delivery_file_id:null,target_path:deletion.trim()}]:[])]}
    const key=JSON.stringify(input);if(retry.current?.key!==key)retry.current={key,id:crypto.randomUUID()}
    await api.collectWorkChangeSet(work,{...input,request_id:retry.current.id})
    retry.current=null;if(live.current){setSelected({});setDeletion('');setSummary('')}
  })
  const download=(item:WorkChangeSet,file:WorkChangeSet['files'][number],variant:'base'|'proposed')=>act(async()=>{
    const blob=await downloadChangeSetFile(item.id,file.id,variant,{maxBytes:20*1024*1024})
    if(!live.current)return
    const url=URL.createObjectURL(blob),anchor=document.createElement('a');anchor.href=url;anchor.download=file.target_path.split('/').at(-1)!;anchor.click();setTimeout(()=>URL.revokeObjectURL(url),1000)
  })
  return <section className="space-y-3 border-t border-border pt-4 text-xs" aria-label={tr('workspaceMergeDeliverables')}>
    <div className="flex items-center justify-between gap-2"><h3 className="font-semibold">{tr('workspaceMergeIntoGroupFiles')}</h3><Button size="sm" variant="ghost" disabled={busy||loading} onClick={()=>{setError('');void load()}}>{tr('uiRefresh')}</Button></div>
    <p className="text-muted-foreground">{tr('workspaceChooseFilesAndDestinationPathsThenSubmit')}</p>
    {canReview&&<details className="rounded border border-border p-3"><summary className="cursor-pointer">{tr('workspaceCreateChangeSet')}</summary><div className="mt-3 space-y-2">
      {files.map(file=><div key={file.id} className="space-y-1"><label className="flex items-center gap-2"><input type="checkbox" disabled={busy} checked={file.id in selected} onChange={event=>setSelected(old=>{const next={...old};if(event.target.checked)next[file.id]=file.name;else delete next[file.id];return next})}/><span className="break-all">{file.source} · {file.name} · {file.size} {tr('workspaceBytes')}</span></label>
        {file.id in selected&&<Input aria-label={tr('workspaceDestinationPathInGroupFolder') + ' '+file.name} value={selected[file.id]} disabled={busy} onChange={e=>setSelected(old=>({...old,[file.id]:e.target.value}))}/>}</div>)}
      <Input aria-label={tr('workspaceGroupFileToDelete')} placeholder={tr('workspaceOptionalRelativePathOfTheGroupFile')} value={deletion} disabled={busy} onChange={e=>setDeletion(e.target.value)}/>
      <Textarea aria-label={tr('workspaceMergeNotes')} placeholder={tr('workspaceDescribeTheFileChanges')} maxLength={4000} value={summary} disabled={busy} onChange={e=>setSummary(e.target.value)}/>
      <Button size="sm" disabled={busy||(!Object.keys(selected).length&&!deletion.trim())} onClick={()=>void collect()}>{tr('workspaceSubmitForReview')}</Button>
    </div></details>}
    {loading&&!items.length&&<p>{tr('workspaceLoadingChangeSets')}</p>}
    {!loading&&!items.length&&<p className="text-muted-foreground">{tr('workspaceNoFileChangesYet')}</p>}
    {items.map(item=><article key={item.id} className="space-y-2 rounded border border-border p-3">
      <div className="flex flex-wrap justify-between gap-2"><strong>{labels[item.status]??item.status}</strong><time className="text-muted-foreground">{new Date(item.created_at).toLocaleString()}</time></div>
      {item.summary&&<p className="whitespace-pre-wrap break-words">{item.summary}</p>}
      {item.files.map(file=><div key={file.id} className="flex flex-wrap items-center gap-2"><span className="break-all">{{add:tr('workspaceAdd'),update:tr('workspaceUpdate2'),delete:tr('uiDeleteWorkbenchSchedules')}[file.change]} · {file.target_path}</span>
        {file.base_sha256&&<button className="text-primary underline" disabled={busy} onClick={()=>void download(item,file,'base')}>{tr('workspaceDownloadOriginal')}</button>}
        {file.sha256&&<button className="text-primary underline" disabled={busy} onClick={()=>void download(item,file,'proposed')}>{tr('workspaceDownloadRevision')}</button>}</div>)}
      {item.reviewed_by&&<p className="text-muted-foreground">{tr('workspaceReviewer')}{item.reviewed_by}</p>}
      {item.review_reason&&<p className="whitespace-pre-wrap">{tr('workspaceReviewNotes')}{item.review_reason}</p>}
      {item.rollback_reason&&<p className="whitespace-pre-wrap">{tr('workspaceRollbackNotes')}{item.rollback_reason}</p>}
      {['applying','rolling_back'].includes(item.status)&&<p className="text-amber-600">{tr('workspaceFinishThePendingFileOperationToRestore')}</p>}
      {canReview&&item.can_review&&['pending_review','applying','merged','rolling_back'].includes(item.status)&&<div className="space-y-2">
        {['pending_review','merged'].includes(item.status)&&<Textarea aria-label={tr('workspaceReviewOrRollbackReason')} maxLength={4000} value={reasons[item.id]??''} disabled={busy} onChange={e=>setReasons(old=>({...old,[item.id]:e.target.value}))} placeholder={item.status==='merged'?tr('workspaceEnterARollbackReason'):tr('workspaceReviewNotesRequiredWhenReturningChanges')}/>}
        <div className="flex flex-wrap gap-2">{['pending_review','applying'].includes(item.status)?<>
          <Button size="sm" disabled={busy} onClick={()=>void act(()=>api.reviewWorkChangeSet(item.id,item.version,'approve',reasons[item.id]??''))}>{item.status==='applying'?tr('workspaceResumeMerge'):tr('workspaceApproveAndMerge')}</Button>
          {item.status==='pending_review'&&<Button size="sm" variant="secondary" disabled={busy||!reasons[item.id]?.trim()} onClick={()=>void act(()=>api.reviewWorkChangeSet(item.id,item.version,'reject',reasons[item.id]))}>{tr('workspaceSendBack')}</Button>}
        </>:<Button size="sm" variant="secondary" disabled={busy||(item.status==='merged'&&!reasons[item.id]?.trim())} onClick={()=>void act(()=>api.rollbackWorkChangeSet(item.id,item.version,item.status==='rolling_back'?item.rollback_reason!:reasons[item.id]))}>{item.status==='rolling_back'?tr('workspaceResumeRollback'):tr('workspaceRestoreFilesFromBeforeTheMerge')}</Button>}</div>
      </div>}
    </article>)}
    {before&&<Button size="sm" variant="ghost" disabled={loading||busy} onClick={()=>void load(before)}>{tr('workspaceLoadEarlierChangeSets')}</Button>}
    {error&&<p role="alert" className="text-destructive">{error}</p>}
  </section>
}
