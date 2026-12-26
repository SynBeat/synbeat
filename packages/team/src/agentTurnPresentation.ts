import { localText, currentLanguage } from './language'
import { roomToolDescription } from './roomJobPresentation'
import type { RoomAgentJob } from './api'
import { isLiveRoomJob } from './roomWorkbench'
import type { NativeRuntimeTaskContent,PrivateTaskSnapshot } from '@synbeat/types'
export type AgentBlock =
  | { kind: 'text'; text: string }
  | { kind: 'thinking'; text: string }
  | { kind: 'steering'; text: string; author: string; id?:string; delivery?:'sending'|'pending'; time?:string; avatar?:string; accent?:string; avatarDataUrl?:string|null; avatarId?:string }
  | { kind: 'tool'; id: string; name: string; input: string; state: 'running' | 'success' | 'error' | 'cancelled'; result?: string; startedAt?: number; endedAt?: number; detail?: import('@synbeat/types').NativeToolDetailRef; readDetail?:(ref:import('@synbeat/types').NativeToolDetailRef,signal:AbortSignal)=>Promise<import('@synbeat/types').NativeToolDetail> }

export function toolResultState(error:unknown,result:string){return error?result.endsWith('用户已中断，本工具未完成。')?'cancelled' as const:'error' as const:'success' as const}

/** Complete only unfinished tools; a cancelled turn must retain successful results. */
export function finishAgentTools(blocks:AgentBlock[], state:string, now=Date.now()):AgentBlock[]{
  return blocks.map(block=>block.kind==='tool'&&block.state==='running'
    ? {...block,state:state==='cancelled'?'cancelled':'error',endedAt:now,result:state==='cancelled'?localText("You interrupted this tool before it finished.", "用户已中断，本工具未完成。"):localText("The run ended without a tool result.", "运行已结束，但没有收到工具结果。")}
    : block)
}

const renderedNative=new WeakMap<NativeRuntimeTaskContent,{state:string;language:string;blocks:AgentBlock[]}>()
/** Execution adapters feed the same ordered event renderer. */
export function nativeTaskBlocks(content:NativeRuntimeTaskContent,state:string):AgentBlock[]{
  const cached=renderedNative.get(content)
  if(cached&&cached.state===state&&cached.language===currentLanguage())return cached.blocks
  const blocks:AgentBlock[]=[]
  function addTool(tool:NativeRuntimeTaskContent['tools'][number]){
    const result=tool.state==='failed'&&tool.result==='Could not confirm authorization. The tool stopped.'
      ?localText(tool.result,'未能确认当前授权，工具已停止。'):tool.result
    blocks.push({kind:'tool',id:tool.id,name:tool.name.replace(/^Claude Code · /,''),input:tool.arguments,
      result,startedAt:tool.startedAt,endedAt:tool.endedAt,...(tool.detail?{detail:tool.detail}:{}),
      state:tool.state==='running'?'running':toolResultState(tool.state==='failed',tool.result)})
  }
  if(content.timeline){
    const offsets={text:0,thinking:0}
    for(const part of content.timeline){
      if(part.kind==='tool'){const tool=content.tools[part.index];if(tool)addTool(tool);continue}
      const source=part.kind==='text'?content.streamText??content.outputText:content.reasoningSummary
      const text=source.slice(offsets[part.kind],part.end)
      offsets[part.kind]=part.end
      if(text)blocks.push({kind:part.kind,text})
    }
    if(content.streamText!==undefined&&content.outputText){
      const last=blocks.at(-1)
      const texts=blocks.flatMap(b=>b.kind==='text'?[b.text]:[])
      if(last?.kind==='text'&&content.outputText.startsWith(last.text))last.text=content.outputText
      else if(!(last?.kind==='text'&&last.text.trimEnd().endsWith(content.outputText.trim()))&&
          texts.join('')!==content.outputText&&texts.join('\n')!==content.outputText)
        blocks.push({kind:'text',text:content.outputText})
    }
  }else{
    if(content.reasoningSummary)blocks.push({kind:'thinking',text:content.reasoningSummary})
    for(const tool of content.tools)addTool(tool)
    if(content.outputText)blocks.push({kind:'text',text:content.outputText})
  }
  if(['queued','running','cancelling'].includes(state))return blocks
  const result=finishAgentTools(blocks,state,content.endedAt)
  renderedNative.set(content,{state,language:currentLanguage(),blocks:result})
  return result
}

export function privateTaskBlocks(snapshot:PrivateTaskSnapshot):AgentBlock[]{
  if(snapshot.events?.length)return snapshot.events.map(event=>event.kind==='tool'
    ? {...event,state:event.state==='running'?'running':toolResultState(event.state==='failed',event.result||'')}
    : event.kind==='steering'?{kind:'steering',id:event.id,text:event.text,author:localText("You", "你"),delivery:event.delivery==='pending'?'pending':undefined}:event)
  return snapshot.output ? [{kind:'text',text:snapshot.output}] : []
}

export function toolFailureNotice(blocks: AgentBlock[]): string | undefined {
  const cancelled=blocks.filter(block=>block.kind==='tool'&&block.state==='cancelled').length
  const failures = blocks.filter((block): block is Extract<AgentBlock, { kind: 'tool' }> => block.kind === 'tool' && block.state === 'error')
  if (!failures.length) return cancelled?(currentLanguage() === 'en' ? `Tools interrupted by user: ${cancelled}` : `${cancelled} 项工具已由用户中断`):undefined
  if (failures.every(block => /^工具尚未派发[；;]/.test(block.result || ''))) {
    return (currentLanguage() === 'en' ? `Tools skipped: ${failures.length}` : `${failures.length} 项工具未执行`)
  }
  return (currentLanguage() === 'en' ? `Tool calls failed: ${failures.length}` : `${failures.length} 项工具调用失败`)
}

export function roomJobBlocks(job:Pick<RoomAgentJob,'status'|'progress'>):AgentBlock[]{
  const live=isLiveRoomJob(job)
  if(job.progress.events?.length)return job.progress.events.map(event=>event.kind==='tool'
    ? {kind:'tool',id:event.id,name:event.name,input:event.input,result:event.result??(event.state==='running'&&!live?job.status==='cancelled'?localText("You interrupted this tool before it finished.", "用户已中断，本工具未完成。"):localText("The run ended without a recorded tool result.", "运行已结束，但未记录工具结果。"):undefined),state:event.state==='running'&&!live&&job.status==='cancelled'?'cancelled':event.state==='completed'?'success':event.state==='failed'||!live?'error':'running'}
    : event)
  return []
}

export function groupProcessBlocks(blocks:AgentBlock[]):AgentBlock[][]{
  const groups:AgentBlock[][]=[]
  for(const block of blocks){
    if(block.kind==='text'||block.kind==='steering'||!groups.length||['text','steering'].includes(groups.at(-1)![0].kind))groups.push([block])
    else groups.at(-1)!.push(block)
  }
  return groups
}

export function processSegmentSummary(blocks:AgentBlock[],live=false){
  const tools=blocks.filter((block):block is Extract<AgentBlock,{kind:'tool'}>=>block.kind==='tool')
  if(!tools.length)return {label:live&&blocks.at(-1)?.kind==='thinking'?localText("Thinking", "正在思考"):live?localText("Processing", "正在处理"):localText("Activity", "处理过程"),target:'',hasTools:false}
  const action=(tool:typeof tools[number])=>roomToolDescription(tool).action.replace(/^(写入文件|修改文件|应用文件修改)$/,localText("Edit file", "编辑文件")).replace(/^执行命令$/,localText("Run command", "运行命令"))
  const active=[...new Set(tools.filter(tool=>tool.state==='running').map(action))]
  const done=[...new Set(tools.filter(tool=>tool.state!=='running'&&tool.state!=='cancelled').map(action))].filter(name=>!active.includes(name))
  const cancelled=tools.some(tool=>tool.state==='cancelled')
  const thinking=live&&!active.length&&blocks.at(-1)?.kind==='thinking'
  const label=[thinking?localText("Thinking", "正在思考"):'',active.length?(currentLanguage() === 'en' ? `In progress: ${active.join(localText(', ', '、'))}` : `正在${active.join(localText(', ', '、'))}`):'',done.length?(currentLanguage() === 'en' ? `Completed: ${done.join(localText(', ', '、'))}${tools.some(tool=>tool.state==='error')?localText("(includes failures)", "（含失败）"):''}` : `已${done.join(localText(', ', '、'))}${tools.some(tool=>tool.state==='error')?'（含失败）':''}`):'',cancelled?localText("Interrupted by user", "用户已中断"):''].filter(Boolean).join(localText(', ', '，'))
  const actions=new Set(tools.map(action))
  return {label,target:!thinking&&actions.size===1?roomToolDescription(tools.at(-1)!).target:'',hasTools:true}
}

/** Prefer an explicit runtime answer. Old transcripts use the last nonempty text
 * segment, including when housekeeping tools follow it. Never discard earlier text. */
export function splitAgentTurn(blocks: AgentBlock[], options: { finalText?: string; running?: boolean } = {}): { answer: string; process: AgentBlock[] } {
  const process = blocks.map(block => ({ ...block }))
  const explicit = options.finalText !== undefined
  const index = process.findLastIndex(block => block.kind === 'text' && block.text.trim() !== '')
  const last = process[index]
  let answer = explicit ? options.finalText! : last?.kind === 'text' ? last.text : ''
  // Older Hub versions persisted concatenated commentary as the room reply.
  // Only repair exact matches, leaving distinct authored answers untouched.
  if(explicit && !options.running && last?.kind==='text' && answer!==last.text){
    const parts=blocks.flatMap(block=>block.kind==='text'?[block.text]:[])
    if(parts.length>1 && parts.join('').trim()===answer.trim())answer=last.text
  }
  // While working, a text followed by a tool is commentary, not a final reply.
  if (!explicit && options.running && index < process.length - 1) answer = ''
  if (answer.trim()) {
    // Remove only the matching final occurrence. ACP may combine commentary and
    // answer into a single delta sequence; retain the preceding text in process.
    for (let i = process.length - 1; i >= 0; i--) {
      const block = process[i]
      if (block.kind !== 'text') continue
      const text = block.text.trimEnd(), final = answer.trim()
      if (!text.endsWith(final)) continue
      const prefix = text.slice(0, text.length - final.length).trimEnd()
      if (prefix) block.text = prefix
      else process.splice(i, 1)
      break
    }
  }
  return { answer, process }
}

/** Remove only the failed model response; completed tools and earlier steps stay. */
export function discardResponseTail(blocks:AgentBlock[],textChars:number,reasoningChars:number):AgentBlock[]{
  let text=Math.max(0,textChars),thinking=Math.max(0,reasoningChars)
  return blocks.map(block=>({...block})).reverse().flatMap<AgentBlock>(block=>{
    if(block.kind!=='text'&&block.kind!=='thinking')return [block]
    const remaining=block.kind==='text'?text:thinking,remove=Math.min(remaining,block.text.length)
    if(block.kind==='text')text-=remove;else thinking-=remove
    block.text=remove?block.text.slice(0,-remove):block.text
    return block.text?[block]:[]
  }).reverse()
}

/** Older Pi turns have only a batch result; newer turns also persist individual child cards. */
export function missingSubagentResults(result: string, childIds: ReadonlySet<string>): Array<{id:string;label:string;task?:string;status:string;output:string}> | null {
  try {
    const parsed = JSON.parse(result)
    if (!Array.isArray(parsed.results)) return null
    return parsed.results.filter((item: {id?:string}) => item && typeof item.id === 'string' && !childIds.has(item.id))
  } catch { return null }
}
