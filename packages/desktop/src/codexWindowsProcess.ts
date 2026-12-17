import { isAbsolute } from 'node:path'
import { launchWindowsProcess } from '@synbeat/local-workspace'

export interface WindowsCodexProcessConfiguration {
  executable: string
  cwd: string
  /** Explicit host-owned environment. Never merged with the desktop's process.env. */
  env: Record<string, string>
  timeoutMs: number
}

/** CodexOwnedProcess transport under a Windows Job, with no shell or command overrides.
 * This owns process lifetime ONLY. The inherited-token broker is not filesystem/network
 * isolation. A production host must separately certify the native permission profile,
 * credential boundary and workspace lease before using it. No production factory is enabled here.
 */
export async function launchWindowsCodexProcess(configuration: WindowsCodexProcessConfiguration, signal: AbortSignal) {
  signal.throwIfAborted()
  const input = structuredClone(configuration)
  if (!isAbsolute(input.executable) || !isAbsolute(input.cwd) || !input.env.CODEX_HOME || !isAbsolute(input.env.CODEX_HOME)
    || !Number.isSafeInteger(input.timeoutMs) || input.timeoutMs < 1 || input.timeoutMs > 30 * 60_000) throw new Error('Invalid native Codex process configuration.')
  const child = await launchWindowsProcess({
    executable: input.executable, args: ['app-server', '--listen', 'stdio://'], cwd: input.cwd,
    env: input.env, timeoutMs: input.timeoutMs,
  }, 'command', { signal, startupTimeoutMs: 10_000, stopTimeoutMs: 10_000 })
  // Native diagnostics can contain credentials or local paths; never publish them to Hub/UI.
  child.stderr.resume()
  return { stdin: child.stdin, stdout: child.stdout, exited: child.wait, stop: child.stop }
}
