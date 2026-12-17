import { createHash } from 'node:crypto'
import { memoryHasSecrets, type RemoteToolOperation } from '@synbeat/types'
import { executeNativeTool, NativeToolDenied, type LocalPermissionMode, type NativeToolOperation } from './nativeToolAuthority.js'
import { RemoteToolDenied } from './remoteToolDaemon.js'

/** Host-owned sandbox context. No workspace path is accepted from the cloud. */
export function remoteToolExecutor(context: Omit<Parameters<typeof executeNativeTool>[0], 'operation' | 'signal' | 'mode'> & {
  mode?: LocalPermissionMode
  getPermissionMode?():LocalPermissionMode
  /** Runs in the device worker. macOS uses Seatbelt; Windows requires native execution consent. */
  sandboxFile?(operation: NativeToolOperation, signal: AbortSignal): Promise<{ output?: string; base64?: string }>
}) {
  return async (operation: RemoteToolOperation, signal: AbortSignal): Promise<{ output: string }> => {
    signal.throwIfAborted()
    if(operation.operation==='mcp')throw new RemoteToolDenied('MCP services require an authorized cloud sandbox.')
    if(operation.operation==='read'&&operation.purpose==='project_memory'){
      // A fixed root file must always be read by the sandbox, never by the host
      // or through the external-file approval fallback (including symlinks).
      if(operation.path!=='AGENTS.md'||operation.offset!==undefined||operation.limit!==undefined||!context.sandboxFile)throw new RemoteToolDenied('Project memory sandbox read is unavailable.')
      let result:{base64?:string}
      try{result=await context.sandboxFile({operation:'read',path:'AGENTS.md'},signal)}catch(error){signal.throwIfAborted();if((error as NodeJS.ErrnoException).code==='ENOENT')result={base64:''};else throw new RemoteToolDenied('无法读取项目 AGENTS.md；请检查文件，或关闭项目记忆读取后重试。')}
      signal.throwIfAborted()
      if(typeof result.base64!=='string'||result.base64.length>180000)throw new RemoteToolDenied('项目记忆超过 128 KiB，未上传；请先精简。')
      const bytes=Buffer.from(result.base64,'base64')
      if(bytes.length>128*1024||bytes.includes(0))throw new RemoteToolDenied('项目记忆过大或不是文本，未上传。')
      let content:string
      try{content=new TextDecoder('utf-8',{fatal:true}).decode(bytes)}catch{throw new RemoteToolDenied('项目记忆必须是 UTF-8 文本，未上传。')}
      if(memoryHasSecrets(content))throw new RemoteToolDenied('项目记忆包含疑似密钥或密码，未上传；请先检查。')
      return {output:JSON.stringify({version:1,content,sha256:createHash('sha256').update(content).digest('hex')})}
    }
    if (operation.operation === 'write' && operation.expectedContent !== undefined) {
      if (operation.path !== 'AGENTS.md' || !context.sandboxFile || context.readOnly) throw new RemoteToolDenied('Space memory write is unavailable.')
      const result = await context.sandboxFile(operation, signal)
      return { output: result.output || 'Saved space memory.' }
    }
    const native: NativeToolOperation = operation.operation === 'command'
      ? { operation: operation.scope === 'workspace' ? 'sandbox-command' : 'command', command: operation.command, timeoutMs: operation.timeoutMs }
      : operation.operation === 'read' ? { operation: 'read', path: operation.path } : operation
    let result: { output?: string; base64?: string; localPath?: string }
    try { result = await executeNativeTool({ ...context, mode:context.getPermissionMode?.()||context.mode||'request', operation: native, signal }) }
    catch(error) { if(error instanceof NativeToolDenied)throw new RemoteToolDenied(error.message);throw error }
    if (result.localPath) {
      // executeNativeTool deliberately delegates agent-writable files back into
      // the sandbox. The daemon must never turn this into a host fs read/write.
      if (!context.sandboxFile) throw new RemoteToolDenied('Sandbox file executor is unavailable; no host filesystem fallback.')
      try{result = await context.sandboxFile(native, signal)}
      catch(error){if(error instanceof NativeToolDenied)throw new RemoteToolDenied(error.message);throw error}
    }
    signal.throwIfAborted()
    if (operation.operation !== 'read') return { output: result.output || 'Done.' }
    if (typeof result.base64 !== 'string' || result.base64.length > 3 * 1024 * 1024) throw new Error('Invalid remote file result.')
    const bytes = Buffer.from(result.base64, 'base64')
    if (bytes.includes(0)) throw new RemoteToolDenied('This tool channel currently supports text files only.')
    const lines = bytes.toString('utf8').split('\n'), start = (operation.offset || 1) - 1
    const end = Math.min(lines.length, start + (operation.limit || 2000)), text = lines.slice(start, end).join('\n')
    return { output: text.slice(0, 64000) + (text.length > 64000 || end < lines.length ? '\n[truncated; request a line range]' : '') }
  }
}
