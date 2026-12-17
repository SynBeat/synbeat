import { mkdir, mkdtemp, realpath } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import { ensurePrivateDirectory, launchWindowsProcess, launchWindowsCommand, collectWindowsCommand, windowsUserEnvironment } from '@synbeat/local-workspace'
import type { NativeSandboxOptions, NativeSandboxProcess, NativeSandboxRequest } from './nativeSandbox.js'

const inside = (root: string, path: string) => { const part = relative(root, path); return !part || !isAbsolute(part) && part !== '..' && !part.startsWith('..' + sep) }

/** Ordinary Windows user execution. Job ownership controls lifetime, not file or network access. */
export class WindowsExecution {
  constructor(private readonly options: NativeSandboxOptions) {}
  private authorize() {
    if (!this.options.authorizeWindowsExecution) throw new Error('请在电脑 App 中明确开启 Windows 本机执行权限。')
    this.options.authorizeWindowsExecution()
  }
  async launch(request: NativeSandboxRequest, signal?: AbortSignal): Promise<NativeSandboxProcess> {
    if (process.platform !== 'win32') throw new Error('Windows execution requires Windows.')
    this.authorize()
    signal?.throwIfAborted()
    if (request.internalListener || request.nativeEngines?.opencodeBin || request.nativeEngines?.hermesPython) throw new Error('Windows currently supports Pi only.')
    if (!Number.isSafeInteger(request.timeoutMs) || request.timeoutMs < 0 || request.timeoutMs > 86400000 || !isAbsolute(request.executable) || request.args.some(arg => typeof arg !== 'string' || arg.includes('\0'))) throw new Error('Invalid Windows execution request.')
    const binding = await this.options.authority.resolve(request.bindingId, request.owner, request.access)
    const cwd = await realpath(request.workingDirectory || binding.path), executable = await realpath(request.executable)
    if (!inside(binding.path, cwd)) throw new Error('Working directory is outside the workspace.')
    const roots = await Promise.all(this.options.runtimeReadRoots.map(root => realpath(root)))
    if (!roots.some(root => inside(root, executable))) throw new Error('Executable must belong to a trusted runtime.')
    if (request.modelChannel && (!request.modelChannel.socket.startsWith('\\\\.\\pipe\\LOCAL\\SynBeat-') || !roots.some(root => inside(root, request.modelChannel!.preload)))) throw new Error('Untrusted model channel.')
    const scratch = await realpath(request.runRoot || await mkdtemp(join(tmpdir(), 'ax-run-')))
    if (dirname(scratch) !== await realpath(tmpdir()) || !/^ax-run-[A-Za-z0-9]+$/.test(basename(scratch))) throw new Error('Unsafe Windows run resource root.')
    ensurePrivateDirectory(scratch)
    const home = join(scratch, 'home'), temp = join(scratch, 'tmp')
    await mkdir(home); await mkdir(temp)
    const pathPrefix = dirname(this.options.hostExecutable || executable)
    // Separate runtime state and avoid passing Hub credentials in environment variables.
    // This is housekeeping, not a security boundary against same-user commands.
    const env = { ...windowsUserEnvironment(pathPrefix), HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home, TEMP: temp, TMP: temp,
      SYNBEAT_EXECUTOR_LOCAL_WORKSPACE: binding.path,
      ...(request.skills ? { SYNBEAT_EXECUTOR_LOCAL_SKILLS: JSON.stringify(request.skills) } : {}),
      ...(this.options.runGrantPublicKey ? { SYNBEAT_RUN_GRANT_PUBLIC_KEY: this.options.runGrantPublicKey } : {}),
      ...(request.modelChannel ? { NODE_OPTIONS: `--import=${JSON.stringify(pathToFileURL(request.modelChannel.preload).href)}`, SYNBEAT_EXECUTOR_MODEL_SOCKET: request.modelChannel.socket, ...(request.modelChannel.capability ? { SYNBEAT_EXECUTOR_MODEL_CAPABILITY: request.modelChannel.capability } : {}) } : {}),
    }
    const lifetime = new AbortController(), commands = new Set<Promise<string>>()
    let child: Awaited<ReturnType<typeof launchWindowsProcess>> | undefined
    const stopCommands = async () => {
      lifetime.abort()
      const results = await Promise.allSettled([...commands])
      const failure = results.find(result => result.status === 'rejected' && result.reason?.name !== 'AbortError')
      if (failure?.status === 'rejected') throw failure.reason
    }
    const stop = async () => { try { await stopCommands() } finally { await child?.stop() } }
    const unsubscribe = this.options.authority.onRevoked(request.bindingId, request.owner, () => { void stop().catch(() => undefined) })
    try {
      await this.options.authority.resolve(request.bindingId, request.owner, request.access)
      this.authorize(); lifetime.signal.throwIfAborted()
      child = await launchWindowsProcess({ executable, args: request.args, cwd, env, timeoutMs: request.timeoutMs }, 'command', { signal: AbortSignal.any([lifetime.signal, ...(signal ? [signal] : [])]) })
      const wait = child.wait.finally(async () => { unsubscribe(); await stopCommands() }); void wait.catch(() => undefined)
      return { ...child, stop, resourceRoot: scratch, wait, runCommand: (command, directory, timeoutMs, signal) => {
        const combined = AbortSignal.any([signal, lifetime.signal])
        const pending = (async () => {
          this.authorize(); combined.throwIfAborted()
          await this.options.authority.resolve(request.bindingId, request.owner, request.access)
          if (request.access !== 'write' || !inside(binding.path, await realpath(directory))) throw new Error('Command requires a writable workspace directory.')
          return collectWindowsCommand(await launchWindowsCommand(command, directory, timeoutMs, combined, pathPrefix), timeoutMs, combined)
        })()
        commands.add(pending)
        return pending.finally(() => { commands.delete(pending) })
      } }
    } catch (error) { unsubscribe(); await stop(); throw error }
  }
}
