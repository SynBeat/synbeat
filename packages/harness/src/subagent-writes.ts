import { realpathSync, statSync } from 'node:fs'
import { basename, dirname, join, resolve, posix } from 'node:path'

export const CHILD_WRITE_CONFLICT = 'SUBAGENT_WRITE_CONFLICT: another child owns this file or workspace command. Do not retry or bypass with a shell. Report the conflict and let the parent reread and merge after all children finish.'

/** Claims last for the parent turn: releasing after each tool would still lose stale edits. */
export class SubagentWrites {
  private readonly files = new Map<string, string>()
  private commandOwner?: string
  claim(owner: string, paths: string[] | null) {
    if (this.commandOwner && this.commandOwner !== owner) throw new Error(CHILD_WRITE_CONFLICT)
    if (paths === null) {
      if ([...this.files.values()].some(value => value !== owner)) throw new Error(CHILD_WRITE_CONFLICT)
      this.commandOwner = owner
    } else {
      if (paths.some(path => this.files.has(path) && this.files.get(path) !== owner)) throw new Error(CHILD_WRITE_CONFLICT)
      for (const path of paths) this.files.set(path, owner)
    }
  }
}

/** Remote paths use the execution workspace namespace, never the Hub's filesystem. */
export function childWritePaths(tool: string, args: Record<string, any>, workspace: string, remote = false): string[] | null | undefined {
  const name = tool.replace(/^synbeat_/, '')
  if (['bash', 'terminal', 'command', 'pwsh'].includes(name)) return null
  let paths: string[]
  if (['write', 'write_file', 'edit', 'patch', 'multiedit'].includes(name)) paths = [args.path ?? args.file_path ?? args.filePath]
  else if (name === 'apply_patch') {
    paths = [...String(args.patchText ?? args.patch ?? '').matchAll(/^\*\*\* (?:Add File|Update File|Delete File|Move to): (.+)$/gm)].map(match => match[1])
    if (!paths.length) throw new Error('Cannot identify child patch paths.')
  } else return undefined
  // The Hub cannot canonicalize device absolute/home paths; reserve the whole mutation scope.
  if (paths.some(path => typeof path === 'string' && (path.startsWith('~') || remote && (/^[A-Za-z]:/.test(path) || path.startsWith('/') && !path.startsWith('/workspace/'))))) return null
  return paths.flatMap(path => {
    if (typeof path !== 'string' || !path) throw new Error('Child file operation requires an explicit path.')
    if (remote) return posix.resolve('/workspace', path.replaceAll('\\', '/')).toLowerCase()
    let absolute = resolve(workspace, path), tail: string[] = []
    // Resolve existing ancestors too, so a new file through a symlink is not a second claim.
    for (;;) {
      try { absolute = join(realpathSync(absolute), ...tail); break } catch (error) {
        if (!['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code || '')) throw error
        const parent = dirname(absolute)
        if (parent === absolute) throw error
        tail.unshift(basename(absolute))
        absolute = parent
      }
    }
    const key = process.platform === 'win32' || process.platform === 'darwin' ? absolute.toLowerCase() : absolute
    try { const info = statSync(absolute); return [key, `inode:${info.dev}:${info.ino}`] } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      return [key]
    }
  })
}
