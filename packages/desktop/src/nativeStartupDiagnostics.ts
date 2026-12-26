import type { NativeToolKind } from '@synbeat/types'

const stages = ['storage','lease','manifest','inspection','activity','instructions','process'] as const
export type StartupStage = typeof stages[number]
const codes = new Set(['EACCES','EPERM','EBUSY','EEXIST','ENOENT','ENOTDIR','ENOSPC','EMFILE','ENFILE',
  'ENAMETOOLONG','EINVAL','EIO','EAGAIN','EPIPE','ETIMEDOUT','ECONNRESET','ECONNREFUSED','ERR_CHILD_PROCESS_STDIO_MAXBUFFER'])

// Process errors can include full command lines, paths, environment data and CLI output.
// Only these categorical values may enter the desktop support report.
export function nativeStartupDiagnostic(tool:NativeToolKind, stage:StartupStage, error:unknown) {
  const code = (error as NodeJS.ErrnoException | null)?.code
  return ['native-start',tool,stage,code && codes.has(code) ? code : 'unknown'].join('/')
}

export function isNativeStartupDiagnostic(value:string) {
  const parts=value.split('/')
  return parts.length===4 && parts[0]==='native-start' && (parts[1]==='codex'||parts[1]==='claude-code')
    && stages.some(stage=>stage===parts[2]) && (parts[3]==='unknown'||codes.has(parts[3]))
}
