import { piFollowupTool, piScheduleTool } from './pi-followup-tool.js'
import { Type } from 'typebox'
import { AGENT_MEMORY_DESCRIPTION,MCP_TOOL_DESCRIPTION,MCP_TOOL_PARAMETERS } from '@synbeat/types'
import type { PiInlineExtension } from './pi-bridge.js'
import { nativeFileRequest, nativeToolRequest, nativeMcpRequest } from '../drivers/native-tool-client.js'
import { runNativeCommand } from '../drivers/dsh-native-bash.js'

/** Replace only native desktop tools. The owner process enforces file permissions. */
export function piNativeTools(workspace:string,mode:string,followups=true,mcp=false):PiInlineExtension{
  return pi=>{
    if(followups)piFollowupTool(async(callId,input,signal)=>await nativeToolRequest({operation:'followup',callId,input},signal) as Record<string,unknown>)(pi)
    if(followups)piScheduleTool(async(callId,input,signal)=>await nativeToolRequest({operation:'schedule',callId,input},signal) as Record<string,unknown>)(pi)
    const text=(value:string)=>({content:[{type:'text' as const,text:value}],details:{}})
    if(mcp)pi.registerTool({name:'mcp',label:'MCP',description:MCP_TOOL_DESCRIPTION,parameters:Type.Unsafe<Record<string,unknown>>(MCP_TOOL_PARAMETERS),async execute(id,args,signal){return text(await nativeMcpRequest(args,[id],signal))}})
    pi.registerTool({name:'memory',label:'长期记忆',description:AGENT_MEMORY_DESCRIPTION,parameters:Type.Object({action:Type.Union([Type.Literal('recall'),Type.Literal('remember'),Type.Literal('forget')]),query:Type.Optional(Type.String()),content:Type.Optional(Type.String({maxLength:2000})),old_text:Type.Optional(Type.String()),expected_version:Type.Optional(Type.Union([Type.Integer({minimum:0}),Type.String()])),evidence:Type.Optional(Type.String({maxLength:2000})),scope:Type.Union([Type.Literal('agent'),Type.Literal('space')])},{additionalProperties:false}),async execute(_id,args,signal){return text(JSON.stringify(await nativeToolRequest({operation:'memory',input:args},signal)))}})
    pi.registerTool({name:'read',label:'Read',description:'Read a file. Workspace files are available directly; other files use the current owner permission mode. Use ~/ for the computer home.',parameters:Type.Object({path:Type.String(),offset:Type.Optional(Type.Number()),limit:Type.Optional(Type.Number())}),async execute(_id,args,signal){
      const result=await nativeFileRequest({operation:'read',path:args.path},signal),bytes=Buffer.from(result.base64||'','base64')
      const mime=/\.png$/i.test(args.path)?'image/png':/\.jpe?g$/i.test(args.path)?'image/jpeg':undefined
      if(mime)return {content:[{type:'image' as const,data:bytes.toString('base64'),mimeType:mime}],details:{}}
      const lines=bytes.toString('utf8').split('\n'),start=Math.max(0,(args.offset||1)-1),end=Math.min(lines.length,start+(args.limit||2000))
      const content=lines.slice(start,end).join('\n');return text(content.slice(0,64000)+(content.length>64000||end<lines.length?'\n[truncated; request a line range]':''))
    }})
    pi.registerTool({name:'write',label:'Write',description:'Create or overwrite a file. Outside workspace access is reviewed by the owner permission mode.',parameters:Type.Object({path:Type.String(),content:Type.String()}),async execute(_id,args,signal){return text((await nativeFileRequest({operation:'write',...args},signal)).output||'Written.')}})
    pi.registerTool({name:'edit',label:'Edit',description:'Replace unique exact text in a file. Each edit matches the original file; edits must not overlap.',parameters:Type.Object({path:Type.String(),edits:Type.Array(Type.Object({oldText:Type.String(),newText:Type.String()}))}),async execute(_id,args,signal){return text((await nativeFileRequest({operation:'edit',...args},signal)).output||'Edited.')}})
    pi.registerTool({name:'bash',label:process.platform==='win32'?'Command':'Bash',description:`Run a foreground ${process.platform==='win32'?'Windows PowerShell command as the authorized Windows user. The workspace is the working directory, not a filesystem or network sandbox. App-level approval applies to computer scope':'Bash command, normally inside the workspace sandbox without approval. For internet or computer files outside the sandbox, request execution_scope="computer" with a justification'}. This is a separate command attempt; do not replay commands with unknown side effects. Full access uses the computer directly. No background jobs.`,parameters:Type.Object({command:Type.String(),timeout:Type.Optional(Type.Number()),execution_scope:Type.Optional(Type.Union([Type.Literal('workspace'),Type.Literal('computer')])),justification:Type.Optional(Type.String())}),async execute(_id,args,signal){
      const timeoutMs=Math.min(300000,Math.max(1,(args.timeout||60)*1000)),activeSignal=signal||new AbortController().signal
      if(mode==='full'||args.execution_scope==='computer')return text((await nativeToolRequest({operation:'command',command:args.command,cwd:workspace,timeoutMs,justification:args.justification},signal)).output||'Done.')
      const output=await runNativeCommand(args.command,workspace,timeoutMs,activeSignal)
      return text(output+(process.platform!=='win32'&&/Operation not permitted|Permission denied|Could not resolve|Network is unreachable|sandbox/i.test(output)?'\nIf access beyond this sandbox is needed, submit a separate call with execution_scope="computer" and explain why.':''))
    }})
  }
}
