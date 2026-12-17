import { request } from 'node:http'
import { constants } from 'node:fs'
import { mkdir, open } from 'node:fs/promises'
import { dirname } from 'node:path'
import {createHash} from 'node:crypto'
import {parseRemoteToolResult} from '@synbeat/types'
export async function nativeMcpRequest(input:Record<string,unknown>,identity:string[],signal?:AbortSignal){
  if(identity.some(id=>typeof id!=='string'||!id))throw new Error('MCP requires a stable tool call ID.')
  const callId=createHash('sha256').update(JSON.stringify(identity)).digest('hex')
  const result=parseRemoteToolResult(await nativeToolRequest({operation:'mcp',callId,input:{...input,operation:'mcp'}},signal))
  if(result.id!==callId)throw new Error('MCP result does not match the call.')
  return JSON.stringify(result)
}
/** Only a trusted native host can authorize these exact operations. */
export function nativeToolRequest(operation:Record<string,unknown>,signal?:AbortSignal):Promise<{output?:string;base64?:string;localPath?:string}>{
  const socketPath=process.env.SYNBEAT_EXECUTOR_MODEL_SOCKET,capability=process.env.SYNBEAT_EXECUTOR_MODEL_CAPABILITY
  if(!socketPath||!capability)throw new Error('Native tool authority is unavailable.')
  signal?.throwIfAborted()
  return new Promise((resolve,reject)=>{
    const req=request({socketPath,path:'/native-tools',method:'POST',headers:{authorization:`Bearer ${capability}`,'content-type':'application/json'},signal},res=>{
      const chunks:Buffer[]=[];let size=0
      res.on('data',chunk=>{size+=chunk.length;if(size>4*1024*1024){req.destroy(new Error('Native tool response too large.'));return}chunks.push(Buffer.from(chunk))})
      res.on('error',reject);res.on('end',()=>{try{const result=JSON.parse(Buffer.concat(chunks).toString());if(res.statusCode!==200)throw new Error(result.error||'Native tool denied.');resolve(result)}catch(error){reject(error)}})
    })
    req.on('error',reject);req.end(JSON.stringify(operation))
  })
}

/** File operations on agent-writable paths stay inside the OS sandbox. */
export async function nativeFileRequest(operation:{operation:string;path:string;content?:string;edits?:Array<{oldText:string;newText:string}>},signal?:AbortSignal):Promise<{output?:string;base64?:string}>{
  const result=await nativeToolRequest(operation,signal)
  if(!result.localPath)return result
  const path=result.localPath
  signal?.throwIfAborted()
  if(operation.operation==='read'){
    const handle=await open(path,constants.O_RDONLY|constants.O_NOFOLLOW)
    try{const info=await handle.stat();if(!info.isFile()||info.size>2*1024*1024)throw new Error('File exceeds the 2 MiB read limit.');return {base64:(await handle.readFile()).toString('base64')}}finally{await handle.close()}
  }
  if(!['write','edit'].includes(operation.operation))throw new Error('Invalid local file operation.')
  let content=operation.content
  if(operation.operation==='edit'){
    const handle=await open(path,constants.O_RDONLY|constants.O_NOFOLLOW)
    let original:string
    try{const info=await handle.stat();if(!info.isFile()||info.size>1024*1024)throw new Error('File exceeds the edit limit.');original=await handle.readFile('utf8')}finally{await handle.close()}
    if(!Array.isArray(operation.edits)||!operation.edits.length||operation.edits.length>100)throw new Error('Invalid edits.')
    const edits=operation.edits.map(edit=>{if(typeof edit.oldText!=='string'||!edit.oldText||typeof edit.newText!=='string')throw new Error('Invalid edit.');const start=original.indexOf(edit.oldText);if(start<0||original.indexOf(edit.oldText,start+1)>=0)throw new Error('Edit text must match exactly once.');return {start,end:start+edit.oldText.length,text:edit.newText}}).sort((a,b)=>a.start-b.start)
    for(let i=1;i<edits.length;i++)if(edits[i].start<edits[i-1].end)throw new Error('Edits must not overlap.')
    content=original
    for(const edit of edits.reverse())content=content.slice(0,edit.start)+edit.text+content.slice(edit.end)
  }
  if(typeof content!=='string'||Buffer.byteLength(content)>1024*1024)throw new Error('File exceeds the write limit.')
  signal?.throwIfAborted();await mkdir(dirname(path),{recursive:true});signal?.throwIfAborted()
  const handle=await open(path,constants.O_WRONLY|constants.O_CREAT|constants.O_NONBLOCK|constants.O_NOFOLLOW,0o600)
  try{const info=await handle.stat();if(!info.isFile()||info.nlink!==1)throw new Error('Only unlinked regular files can be written.');await handle.truncate(0);await handle.writeFile(content);await handle.sync()}finally{await handle.close()}
  return {output:`${operation.operation==='edit'?'Edited':'Wrote'} ${path}`}
}
