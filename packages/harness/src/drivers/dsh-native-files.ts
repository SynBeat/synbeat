import { installDshChildWrites } from './dsh-child-writes.js'
import { nativeFileRequest } from './native-tool-client.js'
export const name='synbeat-native-files'
export const inject=['tools']
export function apply(ctx:Parameters<typeof installDshChildWrites>[0] & {tools:{register(tool:unknown):void}}){
  if(!process.env.SYNBEAT_EXECUTOR_LOCAL_WORKSPACE)throw new Error('Native files require a local grant.')
  installDshChildWrites(ctx, false)
  for(const operation of ['read','write','edit'] as const){
    ctx.tools.register({name:operation,description:`${operation} a file using the device owner's permission mode. Workspace files are available directly; external files may require approval. Use ~/ for the computer home.`,
      parameters:{type:'object',required:operation==='read'?['file_path']:operation==='write'?['file_path','content']:['file_path','old_string','new_string'],properties:{file_path:{type:'string'},content:{type:'string'},old_string:{type:'string'},new_string:{type:'string'},sandbox_permissions:{type:'string'},justification:{type:'string'},offset:{type:'integer',minimum:1},limit:{type:'integer',minimum:1}}},
      output:{schema:{type:'string'},render:(_args:unknown,value:string)=>[{type:'text',text:value}]},
      async execute(args:{file_path:string;content?:string;old_string?:string;new_string?:string;offset?:number;limit?:number},exec:{signal:AbortSignal}){
        const result=await nativeFileRequest({operation,path:args.file_path,...(operation==='write'?{content:args.content}:{}),...(operation==='edit'?{edits:[{oldText:args.old_string||'',newText:args.new_string??''}]}:{})},exec.signal)
        if(operation!=='read')return result.output||'Done.'
        const lines=Buffer.from(result.base64||'','base64').toString('utf8').split('\n'),start=Math.max(0,(args.offset||1)-1),end=Math.min(lines.length,start+(args.limit||2000)),text=lines.slice(start,end).join('\n')
        return text.slice(0,64000)+(text.length>64000||end<lines.length?'\n[truncated; request a line range]':'')
      },
    })
  }
}
