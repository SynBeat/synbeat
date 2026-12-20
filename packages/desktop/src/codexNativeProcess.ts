import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { isAbsolute } from 'node:path'
import { launchWindowsProcess } from '@synbeat/local-workspace'

export const CODEX_NATIVE_POLICY = 'codex-native-v1'
/** Personal native Agent policy: host-readable files remain readable; writes stay in the workspace.
 * This is deliberately distinct from Team's managed workspace-only read isolation.
 */
export function codexNativePolicy(readOnly: boolean) {
  const filesystem = '{":root"="read",":workspace_roots"={"."="' + (readOnly ? 'read' : 'write') + '",".git"="read",".agents"="read",".codex"="read",".aws"="read"}}'
  const settings = ['default_permissions="synbeat_native"', 'permissions.synbeat_native.filesystem=' + filesystem, 'permissions.synbeat_native.network.enabled=false']
  return { id: 'synbeat_native', digest: createHash('sha256').update(JSON.stringify([CODEX_NATIVE_POLICY, settings])).digest('hex'), args: settings.flatMap(setting => ['-c', setting]) }
}
export interface CodexNativeProcessConfiguration { executable: string; cwd: string; env: Record<string, string>; readOnly: boolean; timeoutMs: number }
/** Owns a separate native app-server. On Unix cancellation follows Codex and its process group;
 * detached background services are outside that guarantee, as disclosed during connection consent.
 */
export async function launchCodexNativeProcess(input: CodexNativeProcessConfiguration, signal: AbortSignal) {
  signal.throwIfAborted()
  if (!['win32', 'darwin', 'linux'].includes(process.platform) || !isAbsolute(input.executable) || !isAbsolute(input.cwd)
    || !input.env.CODEX_HOME || !isAbsolute(input.env.CODEX_HOME) || !Number.isSafeInteger(input.timeoutMs) || input.timeoutMs < 1 || input.timeoutMs > 30 * 60_000) throw new Error('Invalid native Codex launch configuration.')
  const configuration = structuredClone(input)
  const args = [...codexNativePolicy(configuration.readOnly).args, 'app-server', '--listen', 'stdio://']
  return launchOwnedCLI(configuration,args,signal)
}

export async function launchOwnedCLI(configuration: Pick<CodexNativeProcessConfiguration,'executable'|'env'|'cwd'|'timeoutMs'>, args:string[],signal:AbortSignal) {
  signal.throwIfAborted()
  if (process.platform === 'win32') {
    const child = await launchWindowsProcess({ executable: configuration.executable, args, cwd: configuration.cwd, env: configuration.env, timeoutMs: configuration.timeoutMs }, 'command', { signal, startupTimeoutMs: 10000, stopTimeoutMs: 10000 })
    child.stderr.resume()
    return { stdin: child.stdin, stdout: child.stdout, stderr: child.stderr, exited: child.wait, stop: child.stop }
  }
  const child = spawn(configuration.executable, args, { cwd: configuration.cwd, env: configuration.env, detached: true, stdio: ['pipe', 'pipe', 'pipe'] })
  child.stderr.resume(); child.stdin.on('error', () => undefined)
  let exited = false, stopping: Promise<void> | undefined
  const ended = new Promise<void>((resolve, reject) => { child.once('error', reject); child.once('close', () => { exited = true; resolve() }) })
  void ended.catch(() => undefined)
  const killGroup = (name: NodeJS.Signals) => {
    if (!child.pid || exited) return
    try { process.kill(-child.pid, name) } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error }
  }
  const stop = () => stopping ??= (async () => {
    if (exited) return
    child.stdin.end(); killGroup('SIGTERM')
    const force = setTimeout(() => killGroup('SIGKILL'), 750)
    let deadline: ReturnType<typeof setTimeout> | undefined
    try { await Promise.race([ended, new Promise<never>((_, reject) => { deadline = setTimeout(() => reject(new Error('Native Codex did not stop.')), 10000) })]) }
    finally { clearTimeout(force); clearTimeout(deadline) }
  })()
  const abort = () => { void stop().catch(() => undefined) }
  signal.addEventListener('abort', abort, { once: true })
  const timeout = setTimeout(abort, configuration.timeoutMs)
  void ended.finally(() => { clearTimeout(timeout); signal.removeEventListener('abort', abort) }).catch(() => undefined)
  if (signal.aborted) { await stop(); signal.throwIfAborted() }
  // A failed spawn must be observed before handing a non-process to the protocol client.
  await new Promise<void>((resolve, reject) => { child.once('spawn', resolve); child.once('error', reject) })
  return { stdin: child.stdin, stdout: child.stdout, stderr: child.stderr, exited: ended, stop }
}
