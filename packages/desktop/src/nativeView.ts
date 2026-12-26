import {createHash} from 'node:crypto'
import type {NativeRemoteReply,NativeRuntimeTaskContent,NativeRuntimeTaskView,NativeViewPiece} from '@synbeat/types'

type Tool=NativeRuntimeTaskContent['tools'][number]
export const toolRevision=(tool:Tool)=>createHash('sha256').update(JSON.stringify([tool.id,tool.arguments,tool.result])).digest('hex')

function preview(text:string){
  if(text.length<=160)return text
  const end=/[\uD800-\uDBFF]/.test(text[159])?159:160
  return text.slice(0,end)+'…'
}

// Only project display data. Approval input and digest always travel together, intact.
export function projectTools(taskId:string,tools:Tool[]){
  return tools.map((tool,index)=>{
    if(Buffer.byteLength(tool.arguments)+Buffer.byteLength(tool.result)<=1024)return tool
    return {...tool,arguments:preview(tool.arguments),result:preview(tool.result),
      detail:{taskId,index,revision:toolRevision(tool)}}
  })
}
export function projectView(view:NativeRuntimeTaskView):NativeRuntimeTaskView{
  return {...view,content:{...view.content,tools:projectTools(view.task.id,view.content.tools)}}
}

// JSON has already escaped control characters. Encoding it as a JSON string
// takes at most 3 UTF-8 bytes per UTF-16 unit. Leave room for frame headers.
export function* nativeViewFrames(reply:NativeRemoteReply,more:boolean){
  const json=JSON.stringify(reply.body??null)
  if(reply.status!==200||Buffer.byteLength(json)<=128*1024){
    yield {reply,more}
    return
  }
  for(let offset=0;offset<json.length;){
    let end=Math.min(offset+64*1024,json.length)
    if(end<json.length&&/[\uD800-\uDBFF]/.test(json[end-1]))end--
    const piece:NativeViewPiece={kind:'native.part',offset,text:json.slice(offset,end),last:end===json.length}
    yield {reply:{status:200,body:piece,...(!offset&&reply.timings?{timings:reply.timings}:{})},more:!piece.last||more}
    offset=end
  }
}
