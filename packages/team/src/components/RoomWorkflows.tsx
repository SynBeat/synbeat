import { useMessages } from '../messages.i18n'
import {useWorkbenchRefresh} from './WorkbenchPanel'
import {lazy,Suspense,useEffect,useRef,useState} from 'react'
import {api,type Room,type WorkAssistantDelegation,type StoredRoomWorkflow,type RunDetail,type RuntimeState,type PipelineFormField,type WorkflowReviewDecision} from '../api'
import {ArrowLeft,Check,Circle,Workflow} from 'lucide-react'
import {RoomWorkOverview} from './RoomWorkOverview'
import {WorkDiscussion} from './WorkDiscussion'
import {WorkChangeSets} from './WorkChangeSets'
import type {workbenchItems} from '../roomWorkbench'
import {createSerialPoll} from '../serialPoll'
import {cn} from '../lib/utils'
import type {Subject} from '../App'
import {Button} from './ui/button'
import {Dialog,DialogContent,DialogHeader,DialogTitle,DialogDescription,DialogFooter} from './ui/dialog'
import {Textarea} from './ui/textarea'
import {WorkAssistantPicker} from './WorkAssistant'
import {WorkflowDeliveryLinks,WorkflowDeliverySelection,WorkflowFormFields} from './DeliveryFiles'
import type {AgentSession} from '../api'

const loadFlow = () => import('./WorkflowFeatures').then(module => ({ default: module.TeamFlowModal }))
const Flow = lazy(loadFlow)
function getLabels(tr: ReturnType<typeof useMessages>):Record<string,string> {
  return {open:tr('workReadyToStart'),running:tr('workRunning'),paused:tr('workPaused'),done:tr('workCompleted'),cancelled:tr('workCanceled'),waiting:tr('workWaitingForPreviousSteps'),ready:tr('workReady'),completed:tr('workCompleted'),failed:tr('workRunFailed'),rejected:tr('workspaceReturned'),skipped:tr('workBranchSkipped')}
}
function getReasons(tr: ReturnType<typeof useMessages>):Record<string,string> {
  return {authorization_changed:tr('workMembersOrExecutionPermissionsChangedReview'),node_failed:tr('workAStepFailedCheckTheResults'),branch_input_conflict:tr('workPreviousStepsSelectedDifferentBranchesAdd'),loop_limit:tr('workTheLoopLimitWasReachedBefore'),input_limit_exceeded:tr('workEarlierStepsProducedTooManyFiles')}
}
const currentNodes=(run:StoredRoomWorkflow)=>{
  const latest=new Map(run.nodes.map(n=>[n.station_id,n]))
  return run.graph.stations.flatMap(station=>{const node=latest.get(station.id);return node?[node]:[]})
}
const roundLabel = (tr: ReturnType<typeof useMessages>, node:StoredRoomWorkflow['nodes'][number]) => node.loop_entry
  ? tr('roundLabel', { iteration: node.iteration, attempt: node.attempt })
  : tr('workRound', { round: node.round })
function diagram(run:StoredRoomWorkflow):RunDetail {
  return {id:run.id,name:run.title,workspace_id:run.workspace_id,status:run.state,snapshot:run.graph,tasks:run.nodes.map(n=>{
    const s=run.graph.stations.find(s=>s.id===n.station_id)!
    return {id:n.id,station_id:n.station_id,station_name:n.name,status:n.state==='ready'?'submitted':n.state,to_user:s.actor_user??'',to_agent:s.actor_agent??'',
      round:n.round,iteration:n.iteration,attempt:n.attempt,loop_entry:n.loop_entry,message:n.result,updated_at:run.updated_at}
  })}
}
function diagramRuntime(run:StoredRoomWorkflow):RuntimeState {
  const nodes=currentNodes(run),byStation=new Map(nodes.map(n=>[n.station_id,n]))
  return {nodes:nodes.map(n=>({station_id:n.station_id,state:n.state,current_task:null})),edges:run.graph.edges.map(e=>{
    const source=byStation.get(e.from),traversed=source?.state==='completed'&&(source.type!=='exclusive_gateway'||source.chosen_to===e.to)
    return {from:e.from,to:e.to,condition:e.condition??'',traversed,traversal_count:traversed?1:0,last_route:null}
  })}
}

function NodeHistory({run,work,station,name,onClose,onReview}:{run:string;work:string;station:string;name:string;onClose:()=>void;onReview:(id:string)=>void}){
  const tr = useMessages()
  const labels = getLabels(tr)
  const [items,setItems]=useState<StoredRoomWorkflow['nodes']>([]),[before,setBefore]=useState<number|undefined>(),[next,setNext]=useState<number|null>(null)
  const [busy,setBusy]=useState(true),[error,setError]=useState(''),[retry,setRetry]=useState(0)
  useEffect(()=>{
    const abort=new AbortController();setBusy(true);setError('')
    void api.workflowNodeHistory(run,station,before,abort.signal).then(result=>{
      if(!abort.signal.aborted){setItems(rows=>before?[...rows,...result.items]:result.items);setNext(result.next_before_round)}
    }).catch(reason=>{if(!abort.signal.aborted)setError(reason instanceof Error?reason.message:tr('uiCouldNotLoadHistory'))}).finally(()=>{if(!abort.signal.aborted)setBusy(false)})
    return()=>abort.abort()
  },[run,station,before,retry])
  return <Dialog open onOpenChange={value=>{if(!value)onClose()}}><DialogContent>
    <DialogHeader><DialogTitle>{name} {tr('workspacePreviousRounds')}</DialogTitle><DialogDescription>{tr('workspaceEachLoopAndRevisionKeepsSeparateOutputs')}</DialogDescription></DialogHeader>
    <div className="max-h-[60vh] space-y-3 overflow-auto">{items.map(node=><article key={node.id} className="space-y-2 rounded border border-border p-3 text-sm">
      <p>{roundLabel(tr, node)} · {labels[node.state]??node.state}</p><p className="whitespace-pre-wrap break-words">{node.result}</p>
      <WorkflowDeliveryLinks work={work} files={node.files??[]}/>
      {node.failure_kind&&<p className="text-destructive">{node.failure_kind==='timeout'?tr('workspaceDeadlineExceeded'):node.failure_kind==='stopped'?tr('workspaceRunStoppedManualReviewRequired'):tr('stateFailed')}</p>}
      {Object.entries(node.form_data).map(([key,value])=><p key={key} className="whitespace-pre-wrap break-words">{node.form_schema.find(f=>f.key===key)?.label??key}：{String(value)}</p>)}
      {node.approval?.reviewers.some(r=>r.decision)&&<button className="underline" onClick={()=>onReview(node.id)}>{tr('workspaceViewReviews')}</button>}
    </article>)}</div>
    {error&&<p role="alert" className="text-destructive">{error}<button className="ml-2 underline" onClick={()=>setRetry(v=>v+1)}>{tr('uiRetry')}</button></p>}
    {busy?<p>{tr('uiLoadingArchivedRooms')}</p>:next!==null&&!error&&<Button variant="outline" onClick={()=>setBefore(next)}>{tr('workspaceLoadEarlierRecords')}</Button>}
  </DialogContent></Dialog>
}

export function RoomWorkflows({room,people,onCreate,username,onAssistant,onAssistantTeam,expanded,selectedWorkId,detailRequest,onSelect,discussionDraft,onDiscussionDraftChange}:{room:Room;people:Subject[];onCreate:()=>void;username:string;onAssistant:(session:AgentSession,prompt?:string)=>void;onAssistantTeam:(link:WorkAssistantDelegation)=>Promise<void>;expanded:boolean;selectedWorkId?:string;detailRequest?:{workId:string;tab:'progress'|'discussion'|'results';key:string};onSelect:(id:string|null)=>void;discussionDraft:string;onDiscussionDraftChange:(text:string)=>void}){
  const tr = useMessages()
  const reasons = getReasons(tr)
  const labels = getLabels(tr)
  const [summaries,setSummaries]=useState<Awaited<ReturnType<typeof api.roomWorkSummaries>>>(),[run,setRun]=useState<StoredRoomWorkflow|null>(null),[error,setError]=useState(''),[busy,setBusy]=useState(false),[refresh,setRefresh]=useState(0)
  const [view,setView]=useState<string|null>(null),[editing,setEditing]=useState<{run:string;node:string;version:number;approval:boolean;wake:boolean;message:string;schema:PipelineFormField[];form:Record<string,string>}|null>(null)
  const workbenchRefresh = useWorkbenchRefresh()
  const [tab,setTab]=useState('progress'),[resolvedWork,setResolvedWork]=useState<string>()
  useEffect(()=>{setTab(detailRequest&&detailRequest.workId===selectedWorkId?detailRequest.tab:'progress')},[selectedWorkId,detailRequest?.key])
  const [uploads,setUploads]=useState<File[]>([]),[selectedFiles,setSelectedFiles]=useState<string[]>([])
  useEffect(()=>{setUploads([]);setSelectedFiles([])},[editing?.node])
  const [reviewTask,setReviewTask]=useState<string|null>(null),[decisions,setDecisions]=useState<WorkflowReviewDecision[]|null>(null),[reviewError,setReviewError]=useState('')
  const [history,setHistory]=useState<{run:string;work:string;station:string;name:string}|null>(null)
  useEffect(()=>{
    const abort=new AbortController();setDecisions(null);setReviewError('')
    if(reviewTask)void api.workflowReviewDecisions(reviewTask,abort.signal).then(result=>{if(!abort.signal.aborted)setDecisions(result.decisions)}).catch(reason=>{if(!abort.signal.aborted)setReviewError(reason instanceof Error?reason.message:tr('workspaceCouldNotLoadReviews'))})
    return()=>abort.abort()
  },[reviewTask,room.id])
  useEffect(()=>{setReviewTask(null);setEditing(null);setHistory(null)},[room.id])
  const mounted=useRef(true)
  useEffect(()=>{mounted.current=true;return()=>{mounted.current=false}},[])
  const showList=expanded||!selectedWorkId
  useEffect(()=>{
    const abort=new AbortController()
    const load=async()=>{
      const requests:Promise<void>[]=[]
      if(showList)requests.push(api.roomWorkSummaries(room.id,false,abort.signal).then(value=>{
        if(!abort.signal.aborted)setSummaries(value)
      }))
      if(selectedWorkId)requests.push(api.roomWorkflows(room.id,abort.signal,true,selectedWorkId).then(value=>{
        if(!abort.signal.aborted){setRun(value.items.find(item=>item.work_item_id===selectedWorkId)??null);setResolvedWork(selectedWorkId)}
      }))
      const results=await Promise.allSettled(requests)
      if(abort.signal.aborted)return
      const failed=results.find(r=>r.status==='rejected')
      setError(failed?failed.reason instanceof Error?failed.reason.message:tr('workspaceCouldNotLoadWorkflow'):'')
    }
    const poll=createSerialPoll(load,5000,()=>!document.hidden)
    const changed=(event:Event)=>{
      const data=(event as CustomEvent<{type?:string;room_id?:string}>).detail
      if(data?.type==='hub.reconnected'||data?.type==='workflow.changed'&&data.room_id===room.id)void poll.refresh()
    }
    const resume=()=>{if(!document.hidden)void poll.refresh()}
    window.addEventListener('synbeat:hub-event',changed)
    document.addEventListener('visibilitychange',resume)
    void poll.refresh()
    return()=>{abort.abort();poll.stop();window.removeEventListener('synbeat:hub-event',changed);document.removeEventListener('visibilitychange',resume)}
  },[room.id,refresh,workbenchRefresh,selectedWorkId,showList])
  const act=async(work:()=>Promise<StoredRoomWorkflow>)=>{
    if(busy)return;setBusy(true);setError('')
    try{const saved=await work();if(mounted.current){setRun(saved);setEditing(null);setRefresh(v=>v+1)}}
    catch(reason){if(mounted.current)setError(reason instanceof Error?reason.message:tr('workspaceActionIncompleteTryAgain'))}
    finally{if(mounted.current)setBusy(false)}
  }
  const current=run?.work_item_id===selectedWorkId?run:null
  const selected=current?.id===view?current:null
  const loading=selectedWorkId?resolvedWork!==selectedWorkId:!summaries
  const overview:ReturnType<typeof workbenchItems>=(summaries?.items??[]).map(work=>{
    const state=work.run_status??work.state,finished=['done','cancelled'].includes(state)
    const active=work.current_tasks.filter(node=>['ready','running'].includes(node.state))
    return {work,activity:undefined,jobs:[],finished,needsAction:Boolean(work.requires_my_action),state:state==='running'?'running' as const:'waiting' as const,
      label:work.archived_at?tr('workspaceArchived'):labels[state]??state,description:work.blocked_reason?reasons[work.blocked_reason]||tr('workspaceReviewTheWorkflowBeforeContinuing'):active.map(node=>node.name).join('、')}
  }).sort((a,b)=>Number(b.needsAction)-Number(a.needsAction)||b.work.updated_at.localeCompare(a.work.updated_at))
  const writable=room.my_role!=='viewer'&&room.status==='active'
  return <section className="flex min-h-0 flex-1 text-xs" aria-label={tr('workspaceGroupWorkflows')}>
    {expanded&&overview.length>0&&<nav aria-label={tr('uiSwitchTasks')} className="workbench-work-list w-[220px] shrink-0 overflow-y-auto border-r border-border p-4"><RoomWorkOverview compact items={overview} selectedId={selectedWorkId} onSelect={onSelect} onCreate={onCreate}/><Button variant="ghost" size="sm" className="mt-4 w-full" onClick={()=>onSelect(null)}>{tr('uiAllTasks')}</Button></nav>}
    <div className={cn('min-h-0 min-w-0 flex-1 overflow-y-auto p-4',expanded&&'px-6 py-5')}>
    {error&&<p role="alert" className="px-4 pb-2 text-destructive">{error}<button className="ml-2 underline" onClick={()=>{setError('');setRefresh(v=>v+1)}}>{tr('uiRefresh')}</button></p>}
    {loading?(error?null:<p role="status" className="py-10 text-center text-muted-foreground">{selectedWorkId?tr('workspaceLoadingWorkDetails'):tr('workspaceLoadingWorkItems')}</p>):!selectedWorkId?<RoomWorkOverview items={overview} onSelect={onSelect} onCreate={onCreate}/>:<Button variant="ghost" size="sm" className="mb-3 -ml-2 text-muted-foreground" onClick={()=>onSelect(null)}><ArrowLeft/>{tr('uiAllTasks')}</Button>}
    {!loading&&selectedWorkId&&!current&&<p className="text-muted-foreground">{tr('workspaceThisItemWasArchivedOrIsNo')}</p>}
      {(current?[current]:[]).map(run=><article key={run.id}>
        <section className="rounded-xl border border-primary/15 bg-gradient-to-br from-primary/10 to-card/95 p-4 dark:from-primary/15"><div className="flex items-start justify-between"><div className="flex flex-col"><span className="text-[13px] font-[650]">{run.title}</span><strong className="mt-[5px] w-max rounded-[5px] bg-amber-500/10 px-1.5 py-0.5 text-[10px] text-amber-600 dark:text-amber-400">{labels[run.state]??run.state}</strong></div><b className="text-[21px] font-[650] text-primary">{currentNodes(run).filter(n=>n.state==='completed').length}/{run.graph.stations.length}</b></div><div className="mt-3 h-[5px] overflow-hidden rounded-[3px] bg-foreground/10"><span className="block h-full rounded-[inherit] bg-gradient-to-r from-primary/70 to-primary" style={{width:`${run.graph.stations.length?currentNodes(run).filter(n=>n.state==='completed').length/run.graph.stations.length*100:0}%`}}/></div><p className="my-[11px] text-[11px] leading-normal text-muted-foreground">{run.description||tr('uiProgressUpdatesAsTheWorkflowRuns')}</p></section>
        {run.blocked_reason&&<p className="text-destructive">{reasons[run.blocked_reason]??tr('workspaceReviewTheWorkflowBeforeContinuing')}</p>}
        <div className="mt-3 flex flex-wrap gap-2">
          {writable&&run.can_manage&&run.state==='open'&&<>
            <Button size="sm" disabled={busy} onClick={()=>void act(()=>api.startRoomWorkflow(room.id,run.id,run.version))}>{tr('workspaceStartWorkflow')}</Button>
            <Button size="sm" variant="outline" disabled={busy} onClick={()=>void act(()=>api.controlRoomWorkflow(room.id,run.id,'cancel',run.version))}>{tr('workspaceCancelWorkflow')}</Button>
          </>}
          {writable&&run.can_manage&&['done','cancelled'].includes(run.state)&&<Button size="sm" variant="outline" disabled={busy} onClick={()=>void act(()=>api.archiveRoomWorkflow(room.id,run.id,run.archived_at?'restore':'archive',run.work_item_version))}>{run.archived_at?tr('workspaceUnarchive'):tr('workspaceArchiveWork')}</Button>}
          {writable&&run.can_manage&&['running','paused'].includes(run.state)&&<>
            {!['loop_limit','input_limit_exceeded'].includes(run.blocked_reason??'')&&<Button size="sm" variant="outline" disabled={busy} onClick={()=>void act(()=>api.controlRoomWorkflow(room.id,run.id,run.state==='running'?'pause':run.blocked_reason==='node_failed'?'retry':'resume',run.version))}>{run.state==='running'?tr('workspacePauseWorkflow'):run.blocked_reason==='node_failed'?tr('workspaceRetryFailedSteps'):tr('workspaceResumeWorkflow')}</Button>}
            <Button size="sm" variant="outline" disabled={busy} onClick={()=>void act(()=>api.controlRoomWorkflow(room.id,run.id,'cancel',run.version))}>{tr('workspaceCancelWorkflow')}</Button>
          </>}
        </div>
        {run.state==='paused'&&!run.blocked_reason&&<p className="text-muted-foreground">{tr('workspaceAssignedTasksWillFinishNewStepsWill')}</p>}
        <div className="mt-4 flex gap-4 border-b border-border" role="group" aria-label={tr('uiTaskDetails')}>{[['progress',tr('uiProgressAndAssignments')],['results',tr('uiResults')],['discussion',tr('uiDiscussion')]].map(([id,label])=><button type="button" key={id} aria-pressed={tab===id} className={cn('border-b-2 py-2 text-xs',tab===id?'border-primary text-primary':'border-transparent text-muted-foreground')} onClick={()=>setTab(id)}>{label}</button>)}</div>
        {tab==='progress'&&<section className="mt-[19px]"><div className="flex h-[29px] items-center justify-between"><h3 className="text-xs font-[630]">{tr('uiExecutionPath')}</h3><button type="button" className="flex items-center gap-1 text-[10px] text-primary" onPointerEnter={()=>void loadFlow().catch(()=>{})} onFocus={()=>void loadFlow().catch(()=>{})} onClick={()=>setView(run.id)}><Workflow className="size-3"/>{tr('uiFullWorkflow')}</button></div>
        {currentNodes(run).filter(n=>!['start','end','parallel_gateway','exclusive_gateway'].includes(n.type)).map(n=><div key={n.id} className="flow-step flex min-h-[49px] items-start gap-[9px] py-[7px]">
          <span className={cn('flow-line relative z-[1] grid size-[21px] shrink-0 place-items-center rounded-full [&_svg]:size-[11px]',n.state==='completed'?'bg-emerald-600 text-white':n.state==='running'?'bg-primary/15 text-primary':n.can_complete||n.can_wake?'border border-amber-500/25 bg-amber-500/10 text-amber-600 dark:text-amber-400':'bg-accent text-muted-foreground')}>{n.state==='completed'?<Check/>:n.state==='running'?<span className="size-[7px] animate-pulse rounded-full bg-primary ring-4 ring-primary/10"/>:<Circle/>}</span>
          <div className="min-w-0 flex-1 space-y-2 pt-px"><strong className="block text-[11px] font-[580]">{n.name}</strong><p className="text-[10px] text-muted-foreground">{people.find(p=>p.agent?.id===run.graph.stations.find(s=>s.id===n.station_id)?.actor_agent)?.name||n.assignee||(n.type==='wait_task'?tr('workspaceSystemTimer'):tr('workspaceUnassigned'))} · {labels[n.state]??n.state}</p>
          {n.round>1&&<button className="underline" onClick={()=>setHistory({run:run.id,work:run.work_item_id,station:n.station_id,name:n.name})}>{tr('workspaceViewPreviousRounds')}</button>}
          {n.result&&<details><summary className="cursor-pointer text-muted-foreground">{tr('workspaceOutputsAndFeedback')}</summary><p className="max-h-40 overflow-auto whitespace-pre-wrap break-words py-2">{n.result}</p></details>}
          <WorkflowDeliveryLinks work={run.work_item_id} files={n.files??[]}/>
          {n.deadline_at&&['ready','running'].includes(n.state)&&<p className="text-muted-foreground">{tr('workspaceDeadline')}{new Date(n.deadline_at).toLocaleString()}</p>}
          {n.retry_at&&n.state==='ready'&&<p className="text-muted-foreground">{tr('workspaceAutomaticRetriesStartNoEarlierThan')} {new Date(n.retry_at).toLocaleString()} {tr('workspaceSubjectToResourceAvailability')}</p>}
          {n.failure_kind&&<p className="text-destructive">{n.failure_kind==='timeout'?tr('workspaceStepTimedOut'):n.failure_kind==='stopped'?tr('workspaceRunStopped'):tr('workspaceRunFailed')}。{n.failure_routed?tr('workspaceContinuedAlongTheErrorPath'):run.state==='running'?tr('workspaceWaitingForTheOriginalRunToStop'):tr('workspaceCheckTheOutputsAndRunStatusBefore')}</p>}
          {n.execution_policy?.retry&&<p className="text-muted-foreground">{tr('workspaceThisStep')}{n.loop_entry?tr('workspaceEachLoop'):tr('workspaceThisRound')}{tr('workspaceAllowsUpTo')} {n.execution_policy.retry.max_attempts} {tr('workspaceAttemptsIncludingTheFirstWith')}{n.execution_policy.retry.strategy==='exponential'?tr('workspaceExponential'):tr('workspaceFixed')}{tr('workspaceRetryIntervals')}</p>}
          {n.wait_until&&n.state==='ready'&&<p className="text-muted-foreground">{tr('workspaceWaitingUntil')} {new Date(n.wait_until).toLocaleString()}{tr('workspaceBeforeContinuing')}</p>}
          {n.approval&&<div className="space-y-1 text-muted-foreground">
            <p>{n.approval.legacy_completed?tr('workspaceThisRoundFinishedBeforeSeparateReviewRecords'):tr('workspaceApproved', { mode: n.approval.mode==='all'?tr('workspaceAllMustApprove'):tr('workspaceAnyOneMayApprove'), approved: n.approval.approved, required: n.approval.required })}</p>
            {!n.approval.legacy_completed&&<p>{n.approval.reviewers.map(r=>`${r.name}：${r.decision==='approved'?tr('workspaceApproved2'):r.decision==='rejected'?tr('workspaceReturned'):tr('workspaceNotReviewed')}`).join('；')}</p>}
            {n.approval.mode==='all'&&n.form_schema.length>0&&<p>{tr('workspaceDownstreamConditionsUseTheFormFromLead')} {n.approval.form_source} {tr('workspaceEachReviewerSFormIsKeptSeparately')}</p>}
            {n.approval.reviewers.some(r=>r.decision)&&<button className="underline" onClick={()=>setReviewTask(n.id)}>{tr('workspaceViewReviewsForThisRound')}</button>}
          </div>}
          {Object.keys(n.form_data??{}).length>0&&<dl className="space-y-1">{Object.entries(n.form_data).map(([key,value])=><div key={key} className="flex gap-2"><dt>{n.form_schema.find(f=>f.key===key)?.label??key}</dt><dd className="whitespace-pre-wrap break-words">{String(value)}</dd></div>)}</dl>}
          {writable&&(n.can_complete||n.can_wake)&&<Button size="sm" disabled={busy} onClick={()=>setEditing({run:run.id,node:n.id,version:n.version,approval:n.type==='approval_task',wake:n.can_wake,message:n.can_wake?tr('workspaceContinueRun'):'',schema:n.form_schema??[],form:{}})}>{n.can_wake?tr('workspaceConfirmAndContinue'):n.type==='approval_task'?tr('workspaceReviewDeliverables'):tr('workspaceSubmitDeliverables')}</Button>}
          {writable&&n.can_complete&&n.type==='human_task'&&<WorkAssistantPicker workId={run.work_item_id} taskId={n.id} nodeVersion={n.version} roomId={room.id} workspaceId={room.workspace_id} username={username} onOpen={(session,prompt)=>{onAssistant(session,prompt)}} onOpenTeam={onAssistantTeam}/>}
          </div></div>)}</section>}
        {tab==='results'&&<section className="space-y-3 py-4" aria-label={tr('uiTaskResults')}>{currentNodes(run).filter(n=>n.result||n.files?.length).map(n=><article key={n.id} className="space-y-2 rounded border border-border p-3"><strong>{n.name} · {roundLabel(tr, n)}</strong><p className="whitespace-pre-wrap break-words">{n.result}</p><WorkflowDeliveryLinks work={run.work_item_id} files={n.files??[]}/></article>)}<WorkChangeSets work={run.work_item_id} run={run.run_id} files={currentNodes(run).flatMap(n=>(n.files??[]).map(file=>({...file,source:`${n.name} · ${roundLabel(tr, n)}`})))}/></section>}
        {tab==='discussion'&&<WorkDiscussion key={run.run_id} runId={run.run_id} title={run.title} revision={run.updated_at} draft={discussionDraft} onDraftChange={onDiscussionDraftChange}/>}
      </article>)}
    </div>
    {selected&&<Suspense fallback={<Dialog open onOpenChange={open=>{if(!open)setView(null)}}><DialogContent><DialogTitle>{tr('workspaceLoadingWorkflow')}</DialogTitle></DialogContent></Dialog>}><Flow run={diagram(selected)} runtime={diagramRuntime(selected)} agents={people} onClose={()=>setView(null)}/></Suspense>}
    {history&&<NodeHistory key={history.run+':'+history.station} {...history} onClose={()=>setHistory(null)} onReview={setReviewTask}/>}
    {reviewTask&&<Dialog open onOpenChange={value=>{if(!value)setReviewTask(null)}}><DialogContent>
      <DialogHeader><DialogTitle>{tr('workspaceReviews')}</DialogTitle><DialogDescription>{tr('workspaceOriginalCommentsAndFormsFromEachReviewer')}</DialogDescription></DialogHeader>
      {reviewError?<p role="alert" className="text-destructive">{reviewError}</p>:decisions===null?<p>{tr('uiLoadingArchivedRooms')}</p>:<div className="max-h-[60vh] space-y-4 overflow-auto">
        {!decisions.length&&<p>{tr('workspaceNoReviewsForThisRoundYet')}</p>}{decisions.map(d=><article key={d.reviewer} className="space-y-2 rounded border border-border p-3">
          <p className="font-medium">{d.reviewer} · {d.decision==='approved'?tr('workspaceApprove'):tr('workspaceReturn')}</p><p className="whitespace-pre-wrap break-words text-sm">{d.message}</p>
          {Object.entries(d.form_data).map(([key,value])=><p key={key} className="whitespace-pre-wrap break-words text-sm">{key}：{String(value)}</p>)}
          <time className="text-xs text-muted-foreground">{new Date(d.created_at).toLocaleString()}</time>
        </article>)}
      </div>}
    </DialogContent></Dialog>}
    {editing&&<Dialog open onOpenChange={value=>{if(!value&&!busy)setEditing(null)}}><DialogContent className="max-h-[85dvh] overflow-y-auto">
      <DialogHeader><DialogTitle>{editing.wake?tr('workspaceConfirmAndContinue'):editing.approval?tr('workspaceReviewDeliverables'):tr('workspaceSubmitDeliverables')}</DialogTitle><DialogDescription>{editing.wake?tr('workspaceConfirmThatThePendingItemIsResolved'):editing.approval?tr('workspaceEnterYourDecisionIfYouReturnThe'):tr('workspaceEnterTheDeliverablesAndConfirmToContinue')}</DialogDescription></DialogHeader>
      <Textarea aria-label={tr('workspaceDeliverablesOrReviewDecision')} value={editing.message} maxLength={16000} disabled={busy} onChange={e=>setEditing({...editing,message:e.target.value})}/>
      <WorkflowFormFields schema={editing.schema} value={editing.form} onChange={form=>setEditing({...editing,form})} disabled={busy}/>
      {!editing.approval&&!editing.wake&&<WorkflowDeliverySelection key={editing.node} workspace={room.workspace_id} files={uploads} onFiles={setUploads} selected={selectedFiles} onSelected={setSelectedFiles} disabled={busy}/>}
      {error&&<p role="alert" className="text-sm text-destructive">{error}</p>}
      <DialogFooter>{editing.approval&&<Button variant="outline" disabled={busy||!editing.message.trim()} onClick={()=>void act(()=>api.completeWorkflowNode(room.id,editing.run,editing.node,{action:'reject',version:editing.version,message:editing.message}))}>{tr('workspaceReturnForRevision')}</Button>}
        <Button disabled={busy||(!editing.message.trim()&&(editing.approval||editing.wake||!uploads.length&&!selectedFiles.length))} onClick={()=>void act(()=>api.completeWorkflowNode(room.id,editing.run,editing.node,{action:editing.wake?'wake':'complete',version:editing.version,message:editing.message,...(editing.wake?{}:{form_data:editing.form,...(!editing.approval?{file_paths:selectedFiles}:{})})},!editing.approval&&!editing.wake?uploads:[]))}>{editing.wake?tr('workspaceContinueRun'):editing.approval?tr('workspaceAcceptDeliverables'):tr('workspaceSubmit')}</Button>
      </DialogFooter>
    </DialogContent></Dialog>}
  </section>
}
