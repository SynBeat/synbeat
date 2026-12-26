import { spawn } from 'node:child_process'
import { isAbsolute, join } from 'node:path'
import { launchWindowsProcess } from '@synbeat/local-workspace'

export const CODEX_NATIVE_POLICY = 'codex-native-v1'
/** Personal native Agent policy: host-readable files remain readable; writes stay in the
 * workspace and, as in Codex's own default, in the temporary directory, which builds,
 * tests and package tools need. Network access stays off; a tool that needs it, or a path
 * beyond that, asks the owner of the device, one run at a time.
 * This is deliberately distinct from Team's managed workspace-only read isolation.
 */
export function codexNativePolicy(readOnly: boolean, unattended?:'workspace'|'full') {
  if(unattended){
    if(readOnly||!['workspace','full'].includes(unattended))throw new Error('Invalid unattended Codex policy.')
    const sandbox=unattended==='full'?['-c','sandbox_mode="danger-full-access"']:
      ['-c','sandbox_mode="workspace-write"','-c','sandbox_workspace_write={network_access=true, writable_roots=[]}']
    return {id:'synbeat_native',digest:'native-unattended-v1-'+unattended,args:['-c','approval_policy="never"',...sandbox]}
  }
  // Authorization identifiers for the two existing journal scopes. These are IDs, not
  // executable configuration or a Codex profile name. The write identifier changed with
  // the policy above; the read-only one did not, because that policy did not.
  const digest = readOnly ? '859711f3347f95f10955cf3dc1ae3d7332d62133595dbe34aeb0e78df99103a2'
    : 'a93fa7d2ab967b08086e238ea72e8e47f12b99f1dcc40f6cab2fa11fc9d12214'
  const args = ['-c', 'sandbox_mode="' + (readOnly ? 'read-only' : 'workspace-write') + '"',
    '-c', 'sandbox_workspace_write={network_access=false, writable_roots=[]}']
  return { id: 'synbeat_native', digest, args }
}
export interface CodexNativeProcessConfiguration { executable: string; cwd: string; env: Record<string, string>; readOnly: boolean; unattended?:'workspace'|'full'; timeoutMs: number }
/** Only after local unattended consent. Codex owns the Windows ACLs and can
 * prepare the project before the first remote turn. No model, prompt, task
 * or renderer-supplied command is involved. Never retry without the sandbox. */
export async function prepareWindowsCodexWorkspace(input:Pick<CodexNativeProcessConfiguration,'executable'|'cwd'|'env'>,signal:AbortSignal){
  signal.throwIfAborted()
  const systemRoot=process.env.SystemRoot
  if(process.platform!=='win32'||!systemRoot||!isAbsolute(systemRoot)||!isAbsolute(input.cwd)||!isAbsolute(input.executable))
    throw Error('Invalid sandbox preparation scope.')
  const args=['sandbox',...codexNativePolicy(false,'workspace').args,'--',join(systemRoot,'System32','cmd.exe'),'/d','/c','exit','0']
  const child=await launchWindowsProcess({...input,args,timeoutMs:15*60_000},'command',{signal,startupTimeoutMs:10000})
  child.stdout.resume()
  child.stderr.resume()
  child.stdin.end()
  const result=await child.wait
  signal.throwIfAborted()
  if(result.reason||result.exitCode!==0)throw Error('Codex workspace preparation failed.')
}
/** Owns a separate native app-server. On Unix cancellation follows Codex and its process group;
 * detached background services are outside that guarantee, as disclosed during connection consent.
 */
export async function launchCodexNativeProcess(input: CodexNativeProcessConfiguration, signal: AbortSignal) {
  signal.throwIfAborted()
  if (!['win32', 'darwin', 'linux'].includes(process.platform) || !isAbsolute(input.executable) || !isAbsolute(input.cwd)
    || !input.env.CODEX_HOME || !isAbsolute(input.env.CODEX_HOME) || !Number.isSafeInteger(input.timeoutMs) || input.timeoutMs < 1 || input.timeoutMs > 30 * 60_000) throw new Error('Invalid native Codex launch configuration.')
  const configuration = structuredClone(input)
  const args = [...codexNativePolicy(configuration.readOnly,configuration.unattended).args, 'app-server', '--listen', 'stdio://']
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
