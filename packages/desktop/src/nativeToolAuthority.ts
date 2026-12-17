import { constants } from 'node:fs'
import { mkdir, open, realpath, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'

export type LocalPermissionMode = 'request' | 'auto' | 'full'
/** Definite refusal before any filesystem or process mutation. */
export class NativeToolDenied extends Error {}
export function localPermissionMode(value: unknown): LocalPermissionMode {
  if (value === 'auto') return 'auto'
  if (value === 'full') return 'full'
  return 'request'
}
export interface NativeToolOperation { operation:'read'|'write'|'edit'|'command'|'sandbox-command'; path?:string;content?:string;expectedContent?:string;edits?:Array<{oldText:string;newText:string}>;command?:string;cwd?:string;timeoutMs?:number }
export interface NativeToolApproval { toolName:string;toolInput:Record<string,unknown>;summary:string;severity:'medium'|'high' }
const inside=(root:string,path:string)=>{const part=relative(root,path);return !part||!isAbsolute(part)&&part!=='..'&&!part.startsWith('..'+sep)}
async function canonical(path:string):Promise<string>{
  try{return await realpath(path)}catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;const parent=dirname(path);if(parent===path)throw error;return join(await canonical(parent),basename(path))}
}
/** Conservative automatic review: unknown commands, sensitive paths and overwrites require the owner. */
export function lowRiskExternalOperation(operation:NativeToolOperation,path:string,exists:boolean):boolean{
  if (path.split(sep).some(part=>part.startsWith('.')) || /(?:secret|credential|password|token|keychain|\.pem$|\.key$|\.env|\.sqlite|\.db$)/i.test(path))return false
  if(!/\.(?:txt|md|csv|json|yaml|yml|html|css|js|ts|py|log)$/i.test(path))return false
  return operation.operation==='read'||operation.operation==='write'&&!exists&&/\.(?:txt|md|csv|log)$/i.test(path)&&!/(?:^|\/)(?:Library|Applications|bin|sbin|etc|launchagents|launchdaemons)(?:\/|$)/i.test(path)
}
export async function executeNativeTool(input:{operation:NativeToolOperation;workspace:string;readOnly:boolean;readRoots:string[];sandboxWriteRoots?:string[];mode:LocalPermissionMode;executable:string;signal:AbortSignal;sandboxCommand?(command:string,cwd:string,timeoutMs:number,signal:AbortSignal):Promise<string>;approve?(request:NativeToolApproval,signal:AbortSignal):Promise<boolean>}){
  const {operation:op,signal}=input
  signal.throwIfAborted()
  if(!op||!['read','write','edit','command','sandbox-command'].includes(op.operation))throw new Error('Unsupported native operation.')
  const workspace=await realpath(input.workspace)
  if(op.operation==='command'||op.operation==='sandbox-command'){
    if(input.readOnly)throw new NativeToolDenied('This session is read-only.')
    if(typeof op.command!=='string'||!op.command.trim()||op.command.length>65536)throw new Error('Invalid command.')
    const cwd=await realpath(resolve(workspace,op.cwd||'.')),timeoutMs=op.timeoutMs??60000
    if(!Number.isSafeInteger(timeoutMs)||timeoutMs<1||timeoutMs>300000)throw new Error('Invalid command timeout.')
    if(op.operation==='sandbox-command'){
      if(!inside(workspace,cwd)||!input.sandboxCommand)throw new Error('Sandbox command authority is unavailable for this directory.')
      return {output:await input.sandboxCommand(op.command,cwd,timeoutMs,signal)}
    }
    if(input.mode!=='full'&&!await input.approve?.({toolName:'bash',toolInput:{command:op.command,cwd,timeoutMs,execution_scope:'computer'},severity:'high',summary:'此命令将访问本机文件和互联网，请确认本次执行。'},signal))throw new NativeToolDenied('Computer command was not approved; it did not run.')
    signal.throwIfAborted()
    const {runHostCommand}=await import('@synbeat/local-runtime')
    return {output:await runHostCommand(op.command,cwd,timeoutMs,signal,{executable:input.executable,home:homedir()})}
  }
  if(typeof op.path!=='string'||!op.path||op.path.includes('\0')||op.path.length>4096)throw new Error('Invalid file path.')
  const requested=resolve(workspace,op.path==='~'?homedir():op.path.startsWith('~/')?join(homedir(),op.path.slice(2)):op.path)
  const path=await canonical(requested),mutation=op.operation!=='read'
  if(mutation&&input.readOnly)throw new NativeToolDenied('This session is read-only.')
  // Never act as a privileged filesystem deputy for agent-writable ancestors.
  // The child performs these operations under Seatbelt, including any symlink
  // races after this classification. HOME/TMP are writable too, not only cwd.
  if([workspace,...(input.sandboxWriteRoots||[])].some(root=>inside(root,path)))return {localPath:path}
  if(mutation&&(typeof op.content!=='string'&&op.operation==='write'||Buffer.byteLength(op.content||'')>1024*1024))throw new Error('Invalid file content.')
  const exists=await stat(path).then(info=>{if(!info.isFile())throw new Error('Only regular files are supported.');return true},error=>{if(error.code==='ENOENT')return false;throw error})
  const within=!mutation&&input.readRoots.some(root=>inside(root,path))
  if(!within){
    if(!(input.mode==='full'||input.mode==='auto'&&lowRiskExternalOperation(op,path,exists))&&!await input.approve?.({toolName:op.operation,toolInput:{...op,path},severity:'medium',summary:`${op.operation==='read'?'读取':op.operation==='write'?'写入':'编辑'}工作区外文件：${path}`},signal))throw new NativeToolDenied('External file operation was not approved; no file was changed.')
  }
  signal.throwIfAborted()
  if(await canonical(requested)!==path)throw new Error('File target changed after authorization.')
  if(op.operation==='read'){
    const handle=await open(path,constants.O_RDONLY|constants.O_NOFOLLOW)
    try{const info=await handle.stat();if(!info.isFile()||info.size>2*1024*1024)throw new Error('File exceeds the 2 MiB read limit.');return {base64:(await handle.readFile()).toString('base64')}}finally{await handle.close()}
  }
  let content=op.content||''
  if(op.operation==='edit'){
    if(!Array.isArray(op.edits)||!op.edits.length||op.edits.length>100)throw new Error('Invalid edit list.')
    const handle=await open(path,constants.O_RDONLY|constants.O_NOFOLLOW)
    let original:string
    try{if((await handle.stat()).size>1024*1024)throw new Error('File exceeds the edit limit.');original=await handle.readFile('utf8')}finally{await handle.close()}
    const edits=op.edits.map(edit=>{
      if(typeof edit.oldText!=='string'||!edit.oldText||typeof edit.newText!=='string')throw new Error('Invalid edit.')
      const start=original.indexOf(edit.oldText)
      if(start<0||original.indexOf(edit.oldText,start+1)>=0)throw new Error('Edit text must match exactly once.')
      return {start,end:start+edit.oldText.length,text:edit.newText}
    }).sort((a,b)=>a.start-b.start)
    for(let i=1;i<edits.length;i++)if(edits[i].start<edits[i-1].end)throw new Error('Edits must not overlap.')
    content=original
    for(const edit of edits.reverse())content=content.slice(0,edit.start)+edit.text+content.slice(edit.end)
  }
  if(Buffer.byteLength(content)>1024*1024)throw new Error('File exceeds the write limit.')
  await mkdir(dirname(path),{recursive:true})
  if(await canonical(requested)!==path)throw new Error('File target changed after authorization.')
  signal.throwIfAborted()
  // Auto-approved creation must never become an overwrite while approval is pending.
  const exclusive=!exists&&input.mode==='auto'&&!within
  const handle=await open(path,constants.O_WRONLY|constants.O_CREAT|constants.O_NOFOLLOW|constants.O_NONBLOCK|(exclusive?constants.O_EXCL:0),0o600)
  try{const info=await handle.stat();if(!info.isFile()||info.nlink!==1)throw new Error('Only unlinked regular files can be written.');await handle.truncate(0);await handle.writeFile(content);await handle.sync()}finally{await handle.close()}
  return {output:`${op.operation==='edit'?'Edited':'Wrote'} ${path}`}
}
