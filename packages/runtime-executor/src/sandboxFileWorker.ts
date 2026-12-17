// Deliberately builtin-only: this process has no Harness, model client or profile database.
import { constants } from 'node:fs'
import { lstat, mkdir, open, readFile, unlink, rename } from 'node:fs/promises'
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path'

const within = (root: string, path: string) => { const part = relative(root, path); return !part || !isAbsolute(part) && part !== '..' && !part.startsWith('..' + sep) }
async function readBounded(handle: Awaited<ReturnType<typeof open>>, limit: number) {
  const bytes = Buffer.alloc(limit + 1)
  let size = 0
  while (size < bytes.length) {
    const next = await handle.read(bytes, size, bytes.length - size, null)
    if (!next.bytesRead) break
    size += next.bytesRead
  }
  if (size > limit) throw new Error('File exceeds the read limit.')
  return bytes.subarray(0, size)
}
export class SandboxFileOperationError extends Error {
  constructor(message:string,readonly mutationStarted:boolean,readonly code?:string){super(message)}
}
export async function sandboxFileOperation(workspace: string, readOnly: boolean, value: unknown, creationMode: 0o600 | 0o660 = 0o600) {
  let mutationStarted=false
  try{return await fileOperation(workspace,readOnly,value,creationMode,()=>{mutationStarted=true})}
  catch(error){throw new SandboxFileOperationError(error instanceof Error?error.message:'File operation failed.',mutationStarted,(error as NodeJS.ErrnoException)?.code)}
}
async function fileOperation(workspace: string, readOnly: boolean, value: unknown, creationMode: 0o600 | 0o660, startMutation:()=>void) {
  const op = value as { operation: string; path: string; content?: string; expectedContent?: string; edits?: Array<{ oldText: string; newText: string }> }
  if (!op || !['read', 'write', 'edit'].includes(op.operation) || typeof op.path !== 'string' || !op.path || op.path.includes('\0') || op.path.length > 4096 || Object.keys(op).some(k => !['operation', 'path', 'content', 'edits', 'expectedContent'].includes(k))) throw new Error('Invalid sandbox file operation.')
  if (readOnly && op.operation !== 'read') throw new Error('This environment is read-only.')
  // The host supplies the canonical cwd; validate each requested file path below.
  const root = resolve(workspace), path = resolve(root, op.path)
  if (!within(root, path) || path === root) throw new Error('File is outside the workspace.')
  const validate = async () => {
    let at = root
    for (const part of relative(root, path).split(sep)) {
      at = resolve(at, part)
      try { if ((await lstat(at)).isSymbolicLink()) throw new Error('Linked file paths are not supported.') }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
    }
  }
  await validate()
  if (op.operation === 'read') {
    const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    try {
      const info = await handle.stat()
      if (!info.isFile() || info.size > 2 * 1024 * 1024) throw new Error('Only regular files up to 2 MiB are readable.')
      // Bounded reads even if another process grows the file after stat().
      return { base64: (await readBounded(handle, 2 * 1024 * 1024)).toString('base64') }
    } finally { await handle.close() }
  }
  let content = op.content
  if (op.operation === 'edit') {
    if (!Array.isArray(op.edits) || !op.edits.length || op.edits.length > 100) throw new Error('Invalid edit list.')
    const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    let original: string
    try {
      const info = await handle.stat()
      if (!info.isFile() || info.size > 1024 * 1024) throw new Error('File exceeds the edit limit.')
      original = (await readBounded(handle, 1024 * 1024)).toString('utf8')
    } finally { await handle.close() }
    const edits = op.edits.map(edit => {
      if (!edit || typeof edit.oldText !== 'string' || !edit.oldText || typeof edit.newText !== 'string') throw new Error('Invalid edit.')
      const start = original.indexOf(edit.oldText)
      if (start < 0 || original.indexOf(edit.oldText, start + 1) >= 0) throw new Error('Edit text must match exactly once.')
      return { start, end: start + edit.oldText.length, text: edit.newText }
    }).sort((a, b) => a.start - b.start)
    for (let i = 1; i < edits.length; i++) if (edits[i].start < edits[i - 1].end) throw new Error('Edits must not overlap.')
    content = original
    for (const edit of edits.reverse()) content = content.slice(0, edit.start) + edit.text + content.slice(edit.end)
  }
  if (typeof content !== 'string' || Buffer.byteLength(content) > 1024 * 1024) throw new Error('Invalid file content or write exceeds 1 MiB.')
  if (op.expectedContent !== undefined) {
    if (op.operation !== 'write' || typeof op.expectedContent !== 'string') throw new Error('Invalid expected content.')
    const lockPath = path + '.memory-lock'
    const lock = await open(lockPath, 'wx', creationMode)
    const temporary = path + '.memory-' + process.pid + '-' + Date.now()
    try {
      await validate()
      let current = ''
      try { current = await readFile(path, 'utf8') } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
      if (current !== op.expectedContent) throw new Error('空间记忆已变化，请重新 recall。')
      startMutation()
      const target = await open(temporary, 'wx', creationMode)
      try { await target.writeFile(content); await target.sync() } finally { await target.close() }
      await validate()
      await rename(temporary, path)
      return { output: 'Saved space memory.' }
    } finally {
      await unlink(temporary).catch(() => {})
      await lock.close()
      await unlink(lockPath)
    }
  }
  startMutation()
  await mkdir(dirname(path), { recursive: true }); await validate()
  // OS sandbox is required too: pathname checks alone cannot prevent ancestor races.
  const handle = await open(path, constants.O_WRONLY | constants.O_CREAT | constants.O_NOFOLLOW | constants.O_NONBLOCK, creationMode)
  try {
    const info = await handle.stat()
    if (!info.isFile() || info.nlink !== 1) throw new Error('Only single-link regular files may be changed.')
    await handle.truncate(0); await handle.writeFile(content); await handle.sync()
  } finally { await handle.close() }
  return { output: op.operation === 'edit' ? 'Edited file.' : 'Wrote file.' }
}

export function startSandboxFileWorker() {
  const workspace = process.cwd(), readOnly = process.argv.includes('--read-only')
  let buffer = Buffer.alloc(0), busy = false, retired = false
  const retire = () => { retired = true; process.stdin.destroy(); process.exitCode = 1 }
  process.stdin.on('data', (chunk: Buffer) => {
    if (retired) return
    buffer = Buffer.concat([buffer, chunk])
    if (buffer.length > 2 * 1024 * 1024 + 1) { retire(); return }
    const end = buffer.indexOf(10)
    if (end < 0) return
    if (busy || end !== buffer.length - 1) { retire(); return }
    const line = buffer.subarray(0, end).toString('utf8'); buffer = Buffer.alloc(0); busy = true
    void (async () => {
      let id: string
      try {
        const request = JSON.parse(line)
        if (request.version !== 1 || typeof request.id !== 'string' || !/^[a-f0-9]{32}$/.test(request.id) || Object.keys(request).some(k => !['version', 'id', 'operation'].includes(k))) throw new Error('Invalid file worker request.')
        id = request.id
        let reply
        try { reply = { version: 1, id, result: await sandboxFileOperation(workspace, readOnly, request.operation) } }
        catch (error) { reply = { version: 1, id, error: error instanceof Error ? error.message.slice(0, 2048) : 'File operation failed.', denied: error instanceof SandboxFileOperationError && !error.mutationStarted, code: error instanceof SandboxFileOperationError ? error.code : undefined } }
        if (!retired) await new Promise<void>((resolve, reject) => process.stdout.write(JSON.stringify(reply) + '\n', error => error ? reject(error) : resolve()))
      } catch { retire() }
      finally { busy = false }
    })()
  })
  process.stdin.on('end', () => { if (buffer.length || busy) retire() })
}
