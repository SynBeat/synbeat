import { spawn } from 'node:child_process'
import { createRequire } from 'node:module'
import { chmod, lstat, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createInterface } from 'node:readline'
import { createServer } from 'node:net'
import { LocalWorkspaceAuthority, type LocalWorkspaceOwner } from '@synbeat/local-workspace'
import type { NativeSandboxProcess } from './nativeSandbox.js'
export type { NativeSandboxProcess } from './nativeSandbox.js'

const require = createRequire(import.meta.url)
const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`
const literal = (path: string) => ({ path, literal: true as const })
const inside = (root: string, path: string) => { const part = relative(root, path); return !part || (!isAbsolute(part) && part !== '..' && !part.startsWith(`..${sep}`)) }
/** Native macOS process isolation; no OCI image or Docker dependency.
 * This host API is private to the local runtime, not callable by an agent or cloud message.
 * Prototype: no disk/CPU/PID hard quota claim, no detached-process containment claim.
 */
export class MacSandbox {
  constructor(private readonly options: {
    authority: LocalWorkspaceAuthority
    stateRoot: string
    /** Trusted, packaged runtime code and binaries. Read-only; never selected by a chat. */
    runtimeReadRoots: string[]
    protectedRoots: string[]
    runGrantPublicKey?: string
    /** Fixed Node binary for SRT when the caller itself is Electron. */
    hostExecutable?: string
  }) {}
  async launch(request: { bindingId: string; owner: LocalWorkspaceOwner; executable: string; args: string[]; access: 'read' | 'write'; timeoutMs: number;
    internalListener?:boolean;nativeEngines?:{opencodeBin?:string;hermesPython?:string};runRoot?:string;leasePath?:string; readOnlyRoots?: string[]; modelChannel?: { socket: string; preload: string; capability?: string }; skills?: Array<{ id: string; version: string; sha256: string; path: string }> }): Promise<NativeSandboxProcess> {
    if (process.platform !== 'darwin') throw new Error('Seatbelt backend is available only on macOS; no unrestricted fallback.')
    // Zero is owner-bound lifetime: the private supervisor control socket still
    // kills the process group on stop, revocation or loss of the desktop owner.
    if (!Number.isSafeInteger(request.timeoutMs) || request.timeoutMs < 0 || request.timeoutMs > 86400000) throw new Error('Invalid local execution timeout.')
    const binding = await this.options.authority.resolve(request.bindingId, request.owner, request.access)
    if (!isAbsolute(request.executable) || request.args.some(arg => typeof arg !== 'string' || arg.includes('\0'))) throw new Error('Native execution requires an absolute executable and literal arguments.')
    const executable = await realpath(request.executable)
    const runtimeRoots = await Promise.all(this.options.runtimeReadRoots.map(path => realpath(path)))
    if (runtimeRoots.some(root => inside(root, homedir()))) throw new Error('Runtime read roots cannot expose the user home directory.')
    const systemRoots = ['/System', '/usr', '/bin', '/sbin', '/Library/Apple'].filter(path => path !== '/')
    if (![...runtimeRoots, ...systemRoots].some(root => inside(root, executable))) throw new Error('Executable is outside the packaged runtime.')
    if (!isAbsolute(this.options.stateRoot)) throw new Error('Local runtime state root must be absolute.')
    await mkdir(this.options.stateRoot, { recursive: true, mode: 0o700 })
    const stateRoot = await realpath(this.options.stateRoot)
    if (inside(binding.path, stateRoot) || inside(stateRoot, binding.path) || runtimeRoots.some(root => inside(binding.path, root) || inside(root, binding.path))) throw new Error('Workspace overlaps trusted runtime paths.')
    const protectedRoots = await Promise.all(this.options.protectedRoots.map(path => realpath(path)))
    if (protectedRoots.some(root => inside(binding.path, root) || inside(root, binding.path))) throw new Error('Workspace overlaps protected paths.')
    // Read allowlist: SRT's permissive host-read default is deliberately overridden.
    // Never expose an entire home directory or /private/tmp merely for compatibility.
    const readOnlyRoots = await Promise.all((request.readOnlyRoots || []).map(path => realpath(path)))
    if (readOnlyRoots.some(root => inside(root, homedir()) || inside(root, binding.path) || inside(binding.path, root))) throw new Error('Invalid readonly resource projection.')
    if (request.modelChannel && (!isAbsolute(request.modelChannel.socket) || !runtimeRoots.some(root => inside(root, request.modelChannel!.preload)))) throw new Error('Model channel is not a trusted packaged projection.')
    const nativeEngines:{opencodeBin?:string;hermesPython?:string}={}
    for(const [name,path] of Object.entries(request.nativeEngines||{})){
      const canonical=isAbsolute(path)?await realpath(path):''
      if(!canonical||!runtimeRoots.some(root=>inside(root,canonical)))throw new Error('Engine executable is outside the trusted runtime.')
      nativeEngines[name as keyof typeof nativeEngines]=canonical
    }
    const scratch = request.runRoot || await mkdtemp('/private/tmp/ax-run-')
    const scratchStat=await lstat(scratch)
    if(dirname(scratch)!=='/private/tmp' || !/^ax-run-[A-Za-z0-9]+$/.test(basename(scratch)) || scratchStat.isSymbolicLink() || !scratchStat.isDirectory() || scratchStat.uid!==process.getuid?.() || scratchStat.mode&0o077 || await realpath(scratch)!==scratch)throw new Error('Unsafe run resource root.')
    const home = join(scratch, 'home'), temp = join(scratch, 'tmp')
    const policyPath = join(scratch, 'policy.json')
    let internalPort:number|undefined
    if(request.internalListener){
      if(!nativeEngines.opencodeBin)throw new Error('Private listener requires a trusted OpenCode engine')
      const reservation=createServer()
      await new Promise<void>((resolve,reject)=>{reservation.once('error',reject);reservation.listen(0,'127.0.0.1',resolve)})
      internalPort=(reservation.address() as {port:number}).port
      await new Promise<void>((resolve,reject)=>reservation.close(error=>error?reject(error):resolve()))
    }
    const policy = {
      filesystem: { denyRead: [literal('/')], allowRead: [...systemRoots, ...runtimeRoots, ...readOnlyRoots, '/dev', '/private/etc', binding.path, home, temp].map(literal), allowWrite: [home, temp, ...(request.access === 'write' ? [binding.path] : [])].map(literal), denyWrite: [...runtimeRoots, ...readOnlyRoots, ...protectedRoots.filter(root => !inside(root, home) && !inside(root, temp)), policyPath, '/tmp/claude', '/private/tmp/claude'].map(literal) },
      network: { allowedDomains: [], deniedDomains: [], allowLocalBinding: false, allowAllUnixSockets: false, ...(request.modelChannel ? { allowUnixSockets: [request.modelChannel.socket] } : {}) },
    }
    // Do not inherit model keys, SSH agents, proxy settings, NODE_OPTIONS or the user's HOME.
    const env = { ...(internalPort?{SYNBEAT_OPENCODE_INTERNAL_PORT:String(internalPort)}:{}),...(nativeEngines.opencodeBin?{SYNBEAT_OPENCODE_BIN:nativeEngines.opencodeBin}:{}),...(nativeEngines.hermesPython?{SYNBEAT_HERMES_PYTHON:nativeEngines.hermesPython}:{}), PATH: `${dirname(executable)}:/usr/bin:/bin:/usr/sbin:/sbin`, HOME: home, TMPDIR: temp, CLAUDE_CODE_TMPDIR: temp, LANG: 'en_US.UTF-8', SYNBEAT_EXECUTOR_LOCAL_WORKSPACE: binding.path,
      ...(request.skills ? { SYNBEAT_EXECUTOR_LOCAL_SKILLS: JSON.stringify(request.skills) } : {}),
      ...(request.modelChannel ? { NODE_OPTIONS: `--import=${JSON.stringify(request.modelChannel.preload)}`, SYNBEAT_EXECUTOR_MODEL_SOCKET: request.modelChannel.socket, ...(request.modelChannel.capability ? {SYNBEAT_EXECUTOR_MODEL_CAPABILITY:request.modelChannel.capability} : {}) } : {}),
      ...(this.options.runGrantPublicKey ? { SYNBEAT_RUN_GRANT_PUBLIC_KEY: this.options.runGrantPublicKey } : {}) }
    let child: ReturnType<typeof spawn>
    let stopOnRevoke: () => void = () => { throw new Error('Revocation arrived before process registration.') }
    let unsubscribe = () => undefined as void
    try {
      await chmod(scratch, 0o700)
      await mkdir(home); await mkdir(temp)
      await writeFile(policyPath, JSON.stringify(policy), { mode: 0o600 })
      const cli = require.resolve('@anthropic-ai/sandbox-runtime/dist/cli.js')
      const { NODE_OPTIONS: _preload, SYNBEAT_EXECUTOR_MODEL_SOCKET: _socket, SYNBEAT_EXECUTOR_MODEL_CAPABILITY: _capability, ...hostEnv } = env
      const command=`exec ${request.modelChannel ? `env ${['NODE_OPTIONS', 'SYNBEAT_EXECUTOR_MODEL_SOCKET', ...(request.modelChannel.capability ? ['SYNBEAT_EXECUTOR_MODEL_CAPABILITY'] : [])].map(key => `${key}=${quote(env[key as keyof typeof env] || '')}`).join(' ')} ` : ''}${[executable, ...request.args].map(quote).join(' ')}`
      const supervisor=fileURLToPath(new URL('./runSupervisor.js',import.meta.url))
      await writeFile(join(scratch,'launch.json'),JSON.stringify({internalPort,listenerLauncher:fileURLToPath(new URL('./nativeListenerLauncher.js',import.meta.url)),leasePath:request.leasePath,executable:this.options.hostExecutable||process.execPath,cli,command,cwd:binding.path,env:hostEnv,timeoutMs:request.timeoutMs}),{mode:0o600,flag:'wx'})
      await this.options.authority.resolve(request.bindingId, request.owner, request.access)
      unsubscribe = this.options.authority.onRevoked(request.bindingId, request.owner, () => stopOnRevoke())
      child = spawn(this.options.hostExecutable || process.execPath,[supervisor,scratch],{cwd:binding.path,env:hostEnv,detached:true,stdio:['pipe','pipe','pipe','pipe']})
    } catch (error) { unsubscribe(); await rm(scratch, { recursive: true, force: true }); throw error }
    // Write callbacks report EPIPE to protocol callers; never crash the host on the stream event.
    child.stdin!.on('error', () => undefined)
    const control=child.stdio[3] as import('node:stream').Duplex
    control.on('error',()=>undefined)
    let stopReason:'cancelled'|'timeout'|undefined,result:{exitCode:number;signal:string|null;reason?:'cancelled'|'timeout'}|undefined
    const stopGroup=()=>{if(stopReason)return;stopReason='cancelled';if(!control.destroyed)control.end('stop\n')}
    stopOnRevoke=stopGroup
    const lines=createInterface({input:control})
    lines.on('line',line=>{try{const event=JSON.parse(line);if(event.type==='finished')result={exitCode:event.exitCode,signal:event.signal,...(event.reason?{reason:event.reason==='timeout'?'timeout':'cancelled'}:{})}}catch{/* A broken supervisor reports failure via exit. */}})
    const wait = new Promise<{ exitCode: number; signal: string | null; reason?: 'cancelled' | 'timeout' }>((resolve, reject) => {
      child.once('error', reject)
      child.once('close', (code, signal) => resolve(result || { exitCode:stopReason?130:code===0?1:code??1,signal,...(stopReason?{reason:stopReason}:{}) }))
    }).finally(async () => {
      unsubscribe()
      lines.close();control.destroy()
      await rm(scratch, { recursive: true, force: true })
    })
    void wait.catch(() => undefined)
    return {resourceRoot:scratch,stdin: child.stdin!, stdout: child.stdout!, stderr: child.stderr!, wait, stop: async () => { stopGroup(); await wait } }
  }
}
