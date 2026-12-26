import { localText, currentLanguage } from '../../language'
import { useSidePanel } from '../sidepanel/context'
import { useEffect, useRef, useState, type ReactNode } from 'react'
import { ChevronRight, LoaderCircle, Sparkles, Wrench } from 'lucide-react'
import { cn } from '@/lib/utils'
import { groupProcessBlocks, processSegmentSummary, missingSubagentResults, toolFailureNotice, type AgentBlock } from '../../agentTurnPresentation'
import { roomToolDescription } from '../../roomJobPresentation'

// Team's established presentation, shared by conversations and execution details.
function formatDuration(ms: number): string {
  const seconds = Math.max(1, Math.round(ms / 1000))
  if (seconds < 60) return `${seconds}s`
  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) return `${minutes}m${String(seconds % 60).padStart(2, '0')}s`
  return `${Math.floor(minutes / 60)}h${String(minutes % 60).padStart(2, '0')}m`
}

function inputPreview(value: string): string {
  const flat = value.replace(/\s+/g, ' ').trim()
  return flat.length > 160 ? `${flat.slice(0, 110)} … ${flat.slice(-40)}` : flat
}

function SubtaskEntry({block,syncSource=true}:{block:Extract<AgentBlock,{kind:'tool'}>;syncSource?:boolean}) {
  const panel=useSidePanel()
  let title=localText("Subtask", "子任务");try{title=JSON.parse(block.input).label||title}catch{}
  useEffect(()=>{if(syncSource)panel?.sync(block)},[panel?.sync,block,syncSource])
  return <button type="button" data-testid="open-subtask" className="flex w-full items-center gap-2 rounded-lg border border-border/70 bg-secondary/20 p-2.5 text-left text-xs hover:bg-secondary" onClick={()=>panel?.open({id:`task:${block.id}`,kind:'task',title,block})}>
    {block.state==='running'?<LoaderCircle className="size-3.5 animate-spin"/>:<Sparkles className="size-3.5"/>}<span className="min-w-0 flex-1 truncate">{title}</span><span className="text-muted-foreground">{block.state==='running'?localText("In progress", "进行中"):block.state==='success'?localText("Completed", "已完成"):block.state==='cancelled'?localText("Interrupted by user", "用户已中断"):localText("Stopped or failed", "已停止或失败")}</span><ChevronRight className="size-3.5"/>
  </button>
}

function SubagentResults({ result, childIds }: { result: string; childIds: ReadonlySet<string> }) {
  try {
    const results = missingSubagentResults(result, childIds)
    if (results === null) return <pre className="whitespace-pre-wrap break-words">{result}</pre>
    return <div className="space-y-2">{results.map((item: { id: string; label: string; task?:string; status: string; output: string }) => <SubtaskEntry key={item.id} syncSource={false} block={{kind:'tool',id:item.id,name:'subagent',input:JSON.stringify({label:item.label,task:item.task}),state:item.status==='completed'?'success':'error',result:item.output}}/>)}</div>
  } catch { return <pre className="whitespace-pre-wrap break-words">{result}</pre> }
}

function ToolContents({source,childIds}:{source:Extract<AgentBlock,{kind:'tool'}>;childIds:ReadonlySet<string>}){
  const [detail,setDetail]=useState<import('@synbeat/types').NativeToolDetail>()
  const [loading,setLoading]=useState(false)
  const [error,setError]=useState('')
  const request=useRef<AbortController|null>(null)
  useEffect(()=>()=>{request.current?.abort()},[])
  const load=async()=>{
    if(!source.readDetail||!source.detail||request.current)return
    const controller=new AbortController()
    request.current=controller
    setLoading(true);setError('')
    try{
      const value=await source.readDetail(source.detail,controller.signal)
      if(!controller.signal.aborted)setDetail(value)
    }catch(reason){
      if(!controller.signal.aborted)setError(reason instanceof Error?reason.message:localText('Could not read tool details.','无法读取工具详情。'))
    }finally{
      request.current=null
      if(!controller.signal.aborted)setLoading(false)
    }
  }
  const block=detail?{...source,input:detail.arguments,result:detail.result}:source
  return (
      <div className="space-y-2 py-2 text-[11px]">
        <p className="text-[10px]">{block.name}{block.state === 'running' && typeof block.startedAt === 'number' ? ` · ${formatDuration(Date.now() - block.startedAt)}` : ''}</p>
        {block.input && <div><p className="mb-1">{localText("Input", "输入")}</p><pre className="m-0 whitespace-pre-wrap break-words rounded-md bg-muted/30 p-2 font-mono leading-relaxed">{block.input}</pre></div>}
        {block.result !== undefined && block.name === 'delegate_tasks' && <SubagentResults result={block.result} childIds={childIds} />}
        {block.result !== undefined && block.name !== 'delegate_tasks' && <div><p className="mb-1">{localText("Result", "结果")}</p><pre className={cn('m-0 whitespace-pre-wrap break-words rounded-md bg-muted/30 p-2 font-mono leading-relaxed', block.state === 'error' && 'text-destructive')}>{block.result}</pre></div>}
        {source.detail&&source.readDetail&&!detail&&<div>
          {error&&<p role="alert" className="text-destructive">{error}</p>}
          <button type="button" data-testid="native-tool-detail" disabled={loading} className="py-1 text-xs text-primary hover:underline" onClick={()=>void load()}>
            {loading?localText('Loading…','正在读取…'):error?localText('Retry','重试'):localText('Show full tool record','查看完整工具记录')}
          </button>
        </div>}
      </div>
  )
}

function ProcessRows({ blocks, childIds, flat=false, renderBlock }: { blocks: AgentBlock[]; childIds: ReadonlySet<string>; flat?:boolean; renderBlock:(block:AgentBlock,index:number)=>ReactNode }) {
  return <>{blocks.map((block, index) => {
    if (block.kind === 'steering' || block.kind === 'text') return <div key={index} className="min-w-0">{renderBlock(block,index)}</div>
    if (block.kind === 'thinking') return <details data-testid="process-thinking" open={flat||undefined} key={index} className="min-w-0 text-xs text-muted-foreground"><summary className={cn('flex cursor-pointer list-none items-center gap-2 py-1 [&::-webkit-details-marker]:hidden',flat&&'hidden')}><Sparkles className="size-3.5 shrink-0" /><span>{localText("Reasoning", "思考")}</span><ChevronRight className="size-3 shrink-0 transition-transform [[open]>summary>&]:rotate-90" /></summary><p className="my-1 whitespace-pre-wrap leading-relaxed">{block.text}</p></details>
    if(block.name==='subagent'&&!block.detail)return <SubtaskEntry key={block.id} block={block}/>
    const description = roomToolDescription({ name: block.name, input: block.input })
    const action = block.state === 'running' ? (currentLanguage() === 'en' ? `In progress: ${description.action}` : `正在${description.action}`) : block.state === 'cancelled' ? (currentLanguage() === 'en' ? `${description.action} interrupted` : `${description.action}已中断`) : block.state === 'error' ? (currentLanguage() === 'en' ? `${description.action} failed` : `${description.action}失败`) : (currentLanguage() === 'en' ? `Completed: ${description.action}` : `已${description.action}`)
    return <details open={flat||undefined} key={`${block.id}:${index}`} data-testid="process-tool-row" data-tool-call-id={block.id} className="group/tool min-w-0 text-xs text-muted-foreground">
      <summary aria-busy={block.state==='running'} className={cn('relative flex min-w-0 cursor-pointer list-none items-center gap-2 overflow-hidden rounded py-1 leading-relaxed hover:text-foreground [&::-webkit-details-marker]:hidden',flat&&'hidden')} title={`${block.name}${description.target ? ` · ${description.target}` : ''}`}>
        {block.state === 'running' ? <LoaderCircle className="size-3.5 shrink-0 animate-spin" /> : <Wrench className={cn('size-3.5 shrink-0', block.state === 'error' && 'text-destructive')} />}
        <span className={cn('shrink-0', block.state === 'error' && 'text-destructive')}>{action}</span>
        {description.target && <span className="min-w-0 truncate">{inputPreview(description.target)}</span>}
        <span className="sr-only">{block.name}</span>
        <ChevronRight className="size-3 shrink-0 transition-transform group-open/tool:rotate-90" />
      </summary>
      <ToolContents key={block.detail?block.detail.taskId+':'+block.detail.revision:block.id} source={block} childIds={childIds}/>
    </details>
  })}</>
}

export function ProcessSteps({blocks,running=false,answerStarted=false,renderBlock}:{blocks:AgentBlock[];running?:boolean;answerStarted?:boolean;renderBlock:(block:AgentBlock,index:number)=>ReactNode}){
  const childIds = new Set(blocks.filter(block => block.kind === 'tool' && block.name === 'subagent').map(block => (block as Extract<AgentBlock,{kind:'tool'}>).id))
  const segments=groupProcessBlocks(blocks)
  return <>{segments.map((group,index)=>{
    if(group[0].kind==='text'||group[0].kind==='steering')return <ProcessRows key={index} childIds={childIds} blocks={group} renderBlock={renderBlock}/>
    const live=Boolean(running&&!answerStarted&&index===segments.length-1&&(group.at(-1)?.kind==='thinking'||group.some(block=>block.kind==='tool'&&block.state==='running')))
    const description=processSegmentSummary(group,live)
    const label=description.label
    return <details key={index} className="group/segment min-w-0 text-xs text-muted-foreground" data-testid="process-segment">
      <summary data-testid="process-segment-summary" aria-busy={live} className={cn('relative flex min-w-0 cursor-pointer list-none items-center gap-2 overflow-hidden rounded py-1 leading-relaxed hover:text-foreground [&::-webkit-details-marker]:hidden',live&&'process-active-wave')}>
        {!description.hasTools?<Sparkles className="size-3.5 shrink-0"/>:<Wrench className="size-3.5 shrink-0"/>}
        <span className="min-w-0 truncate" title={label}>{label}</span>{description?.target&&<span className="min-w-0 truncate">{inputPreview(description.target)}</span>}
        <ChevronRight className="size-3 shrink-0 transition-transform group-open/segment:rotate-90"/>
      </summary>
      <div className="max-h-[min(360px,50dvh)] space-y-1 overflow-y-auto overscroll-contain py-1" data-testid="process-segment-content"><ProcessRows childIds={childIds} blocks={group} flat={group.length===1} renderBlock={renderBlock}/></div>
    </details>
  })}</>
}

export function ProcessGroup({ blocks, running, durationMs, startedAt, answerStarted, testId, renderBlock }: { testId?:string;answerStarted?:boolean; durationMs?: number; startedAt?: number; blocks: AgentBlock[]; running?: boolean; autoExpand?: boolean;renderBlock:(block:AgentBlock,index:number)=>ReactNode }) {
  const tools = blocks.filter((block) => block.kind === 'tool')
  const failureNotice = toolFailureNotice(blocks)
  const isRunning = Boolean(running)
  const [disclosure, setDisclosure] = useState({running:isRunning,expanded:isRunning})
  if(disclosure.running!==isRunning)setDisclosure({running:isRunning,expanded:isRunning})
  const expanded=disclosure.running===isRunning?disclosure.expanded:isRunning
  const [, setClock] = useState(0)
  // Derive the default during render so the process folds in the same commit
  // that displays the terminal answer, without a second effect-driven layout.
  useEffect(() => {
    if (!isRunning) return
    const timer = setInterval(() => setClock((value) => value + 1), 1000)
    return () => clearInterval(timer)
  }, [isRunning])
  const starts = tools.map((block) => block.startedAt).filter((value): value is number => typeof value === 'number')
  const ends = tools.map((block) => block.endedAt).filter((value): value is number => typeof value === 'number')
  const duration = isRunning && startedAt != null ? Math.max(0, Date.now() - startedAt) : durationMs ?? (!isRunning && starts.length && ends.length ? Math.max(...ends) - Math.min(...starts) : null)
  const label = duration !== null ? (currentLanguage() === 'en' ? `Duration ${formatDuration(duration)}` : `用时 ${formatDuration(duration)}`) : running ? localText("In progress", "进行中") : localText("Duration unavailable", "用时未记录")
  if (!blocks.length) {
    return <div data-testid={testId} data-live={Boolean(running)} className={cn('w-full min-w-0 text-muted-foreground', failureNotice && 'text-destructive')}>
      <div className="flex items-center gap-2 border-b border-border/80 py-2 text-xs"><span>{label}</span>{failureNotice && <span className="text-[10px]">{failureNotice}</span>}</div>
    </div>
  }
  return <details data-testid={testId} data-live={Boolean(running)} className={cn('w-full min-w-0 text-muted-foreground', failureNotice && 'text-destructive')} open={expanded} onToggle={(event) => setDisclosure({running:isRunning,expanded:event.currentTarget.open})}>
    <summary className="flex cursor-pointer list-none items-center gap-2 border-b border-border/80 py-2 text-xs [&::-webkit-details-marker]:hidden"><span>{label}</span><ChevronRight className={cn('size-3.5 shrink-0 transition-transform', expanded && 'rotate-90')} />{failureNotice && <span className="text-[10px]">{failureNotice}</span>}</summary>
    <div data-testid="shared-process-steps" className="flex flex-col gap-2 py-2"><ProcessSteps blocks={blocks} running={running} answerStarted={answerStarted} renderBlock={renderBlock} /></div>
  </details>
}
