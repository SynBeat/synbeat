import { execFileSync } from 'node:child_process'
import { existsSync, lstatSync, mkdirSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

/** Trusted, project-owned helper. Never resolved from PATH or an Agent's workspace. */
export function windowsProcessHelper(): string {
  const compiled = fileURLToPath(new URL('./windows/SynBeatProcess.exe', import.meta.url))
  return existsSync(compiled) ? compiled : fileURLToPath(new URL('../dist/windows/SynBeatProcess.exe', import.meta.url))
}

/** Windows uses the actual DACL; POSIX mode bits do not express Windows privacy. */
export function assertPrivateStorage(path: string): void {
  const info = lstatSync(path)
  if (info.isSymbolicLink() || !(info.isFile() || info.isDirectory()) || info.isFile() && info.nlink !== 1) throw new Error('Unsafe private storage resource.')
  if (process.platform === 'win32') {
    execFileSync(windowsProcessHelper(), ['check-private', path], { windowsHide: true, stdio: 'pipe', timeout: 10000 })
  } else if (info.mode & 0o077 || process.getuid && info.uid !== process.getuid()) throw new Error('Storage is not private to the current user.')
}

export function ensurePrivateDirectory(path: string): void {
  mkdirSync(path, { recursive: true, mode: 0o700 })
  if (process.platform === 'win32') execFileSync(windowsProcessHelper(), ['private', path], { windowsHide: true, stdio: 'pipe', timeout: 10000 })
  assertPrivateStorage(path)
}
