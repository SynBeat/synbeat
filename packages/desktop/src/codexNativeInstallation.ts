import { execFile, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { readFile, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { promisify } from 'node:util'
import { NativeToolChecks } from './nativeToolChecks.js'
import { NativeToolError } from '@synbeat/types'
import { canonicalJson } from '@synbeat/security'
import { codexIdentity, type AccountGeneration } from './nativeAccounts.js'
import { currentCodex } from './codexDiscovery.js'
import { CodexSetupClient } from './codexProbe.js'

const hash = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex')
const object = (value: unknown): value is Record<string, unknown> => Boolean(value && typeof value === 'object' && !Array.isArray(value))
/** A preparation is read again through a new process at most this often while every hashed
 * input is unchanged. The account, the configuration and the executable are compared on
 * every check, so a change is seen at once; the clock only bounds what is not hashed,
 * such as a managed configuration layer. */
const preparationTtl = 10 * 60_000
/** The bytes of an unchanged executable are read again this rarely, and never on the
 * path that checks a running turn. Its size and change times are compared every time. */
const binaryRecheck = 6 * 60 * 60_000
export type CodexPreparation = {
  unattendedSandbox?: 'workspace'|'full'
  needsWindowsSetup?: boolean; fingerprint: string; launchFingerprint: string; checked: number; executable: string;
  runtimeVersion: string; binaryDigest: string; nativeModelId: string; credentialGeneration: number; configurationDigest: string;
  /** The executable or configuration on disk no longer matches this preparation. A turn
   * already running on it may finish; the process must not serve another turn. */
  stale?: true
}
/** Native account/config remain in CODEX_HOME. Only fingerprints and model selection leave this host object. */
export class CodexNativeInstallation {
  private binary?: { identity:string; checked:number; digest:string; recheck?:Promise<void> }
  private cache?: CodexPreparation
  /** The credential digest the current preparation was read with. It stays on this host. */
  private credentials?: string
  readonly cwd = homedir()
  private readonly inheritedEnv: Record<string,string>
  proxy?:string
  // A device reconnect can reuse this installation after the OS proxy was
  // removed. Never capture the previous override as the inherited environment.
  get env():Record<string,string>{
    if(!this.proxy)return this.inheritedEnv
    const env:Record<string,string>={...this.inheritedEnv,HTTPS_PROXY:this.proxy}
    if(!this.inheritedEnv.NO_PROXY&&!this.inheritedEnv.no_proxy)env.NO_PROXY='localhost,127.0.0.1,::1'
    return env
  }
  get launchEnvironment(){return hash(this.env.HTTPS_PROXY??'')}
  constructor(private readonly generation:AccountGeneration=(_,legacy)=>legacy,
    private readonly retainHistoryClient?:(installation:{executable:string},controller:AbortController,client:CodexSetupClient)=>void) {
    const home = process.env.CODEX_HOME || join(homedir(), '.codex')
    if (!isAbsolute(home)) throw new Error('Codex home must be absolute.')
    this.inheritedEnv = { CODEX_HOME: home, HOME: homedir() }
    for (const [key, value] of Object.entries(process.env)) if (value && ['path', 'systemroot', 'windir', 'userprofile', 'appdata', 'localappdata', 'tmp', 'temp', 'tmpdir', 'lang', 'https_proxy', 'http_proxy', 'all_proxy', 'no_proxy'].includes(key.toLowerCase())) this.inheritedEnv[key] = value
  }
  private readonly checks=new NativeToolChecks<CodexPreparation>('codex')
  inspect(signal: AbortSignal, running = false) {
    return this.checks.run(JSON.stringify([running,this.launchEnvironment]),signal,s=>this.readInstallation(s,running))
  }
  private async readInstallation(signal:AbortSignal,running:boolean):Promise<CodexPreparation>{
    signal.throwIfAborted()
    // Pin the resolved binary during the turn. Stat and hash configuration on
    // every check. A new turn always rediscovers the selected executable.
    const installation = running && this.cache ? { kind: 'found' as const, executable: this.cache.executable } : await currentCodex(signal)
    if (installation.kind !== 'found') throw new NativeToolError('codex',installation.issue==='timeout'?'signature-timeout':'installation')
    const info = await stat(installation.executable, { bigint:true })
    const identity = JSON.stringify([installation.executable, info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].map(String))
    const digestFile = async (name: string) => {
      try { return hash(await readFile(join(this.env.CODEX_HOME, name))) }
      catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 'absent'; throw error }
    }
    const [config, credentials] = await Promise.all([digestFile('config.toml'), readFile(join(this.env.CODEX_HOME,'auth.json')).catch(error=>{
      if(error.code!=='ENOENT')throw error
      return undefined
    })])
    const auth = credentials ? hash(credentials) : 'absent'
    const launchFingerprint = hash(JSON.stringify([identity,config]))
    const fingerprint = hash(JSON.stringify([identity, config, auth]))
    // A running turn keeps the bytes and settings it was launched with. A change on
    // disk ends nothing that is already running; it only means this process serves no
    // further turn. The account is the exception: it is live authority.
    const launched = !running || !this.cache || this.cache.launchFingerprint === launchFingerprint
    // The executable or the configuration changed while the credentials did not. The
    // account cannot have changed with them, so there is nothing to read.
    if (running && this.cache && !launched && this.credentials === auth) return { ...this.cache, stale: true }
    if (running && this.cache && !launched) {
      // A credential change requires a new account probe. Recheck the executable
      // before starting that probe if the installation has also changed.
      const verified = await currentCodex(signal)
      if (verified.kind !== 'found' || verified.executable !== installation.executable)
        throw new NativeToolError('codex','changed','Codex installation changed during inspection.')
    }
    // Token rotation invalidates the probe, not the account.
    if (this.cache?.fingerprint === fingerprint && (running||!this.cache.needsWindowsSetup) && ((running && auth !== 'absent') || Date.now() - this.cache.checked < (running ? 30000 : auth === 'absent' ? 10000 : preparationTtl)))
      return this.cache
    const lifetime = AbortSignal.any([signal, AbortSignal.timeout(8000)])
    const controller=new AbortController()
    const abort=()=>controller.abort(lifetime.reason)
    lifetime.throwIfAborted()
    const child = spawn(installation.executable, ['app-server', '--listen', 'stdio://'], { cwd: this.cwd, env: this.env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] })
    const client = new CodexSetupClient(child, controller.signal,{},this.retainHistoryClient?24*1024*1024:undefined)
    lifetime.addEventListener('abort',abort,{once:true})
    let retained=false
    const fileChecks=new AbortController()
    const fileSignal=AbortSignal.any([lifetime,fileChecks.signal])
    try {
      // The executable has already passed discovery and publisher verification.
      // Its version and digest do not depend on the app-server handshake.
      const ready=client.request('initialize', { clientInfo: { name: 'synbeat_native_configuration', title: 'SynBeat', version: '0.1.0' }, capabilities: { experimentalApi: true } })
        .then(()=>client.initialized())
      const [{account,read,model},version,binaryDigest,sandbox] = await Promise.all([
        (async()=>{
          await ready
          const [account,read] = await Promise.all([client.request('account/read', { refreshToken: false }),
            client.request('config/read', { includeLayers: false })])
          if (!object(account) || account.requiresOpenaiAuth !== false && !object(account.account)) throw new NativeToolError('codex','signed-out','请先登录本机 Codex。')
          if (!object(read) || !object(read.config)) throw new NativeToolError('codex','configuration','无法读取 Codex 的原生配置。')
          let model = typeof read.config.model === 'string' ? read.config.model : ''
          if (!model) {
            const list = await client.request('model/list', { limit: 100 })
            const selected = object(list) && Array.isArray(list.data) && list.data.find(item => object(item) && item.isDefault === true)
            if (object(selected) && typeof selected.model === 'string') model = selected.model
          }
          if (!model || model.length > 256) throw new NativeToolError('codex','model','请先在 Codex 中选择可用模型。')
          return {account,read,model}
        })(),
        (async()=>{
          const version = (await promisify(execFile)(installation.executable, ['--version'], { cwd: this.cwd, env: this.env, windowsHide: true, signal: fileSignal, timeout: 5000 })).stdout.trim().replace(/^codex-cli /, '')
          return version
        })(),
        // Nothing is launched from this preparation while a turn runs on other bytes or
        // settings, so the executable is not read here.
        running && this.cache && !launched ? this.cache.binaryDigest : this.digest(installation.executable, identity, fileSignal),
        // Readiness uses the existing inspection process. Only the user-initiated
        // connector action may call setupStart. Older CLIs lack this method.
        process.platform==='win32' ? ready.then(()=>client.request('windowsSandbox/readiness',null).catch(()=>undefined)) : undefined,
      ])
      const credential = hash(canonicalJson([auth, account.account ?? null, account.requiresOpenaiAuth ?? null]))
      if(await digestFile('auth.json')!==auth)throw new NativeToolError('codex','changed','Codex credentials changed during inspection.')
      lifetime.throwIfAborted()
      const credentialGeneration=this.generation(codexIdentity(account.account, credentials),parseInt(credential.slice(0,12),16)+1)
      if(running && this.cache && this.cache.credentialGeneration!==credentialGeneration)throw new NativeToolError('codex','changed','Codex account changed during execution.')
      if(running && this.cache && !launched)return { ...this.cache, stale: true }
      const windows=object(read.config)?read.config.windows:undefined
      const needsWindowsSetup=object(sandbox)&&(sandbox.status==='notConfigured'||sandbox.status==='updateRequired')
        && !(object(windows)&&windows.sandbox==='unelevated')
      // Only a positively unconfigured installation may offer full access on
      // Windows. Keep configured, outdated and unknown sandboxes in place.
      const unconfigured=object(sandbox)&&sandbox.status==='notConfigured'&&
        (windows==null||object(windows)&&windows.sandbox==null)
      this.cache = { needsWindowsSetup, unattendedSandbox: process.platform==='win32'&&!unconfigured?'workspace':'full',
        fingerprint, launchFingerprint, checked: Date.now(), executable: installation.executable, runtimeVersion: version, binaryDigest, nativeModelId: model,
        credentialGeneration, configurationDigest: hash(canonicalJson(read.config)) }
      this.credentials = auth
      lifetime.throwIfAborted()
      // Reuse the verified setup process for read-only history, never for execution.
      if(this.retainHistoryClient&&client.reusable){
        lifetime.removeEventListener('abort',abort)
        this.retainHistoryClient(this.cache,controller,client)
        retained=true
      }
      return this.cache
    } finally {
      fileChecks.abort()
      lifetime.removeEventListener('abort',abort)
      if(!retained)await client.close()
    }
  }
  /** The digest of the executable's bytes. A file that changed on disk is read before
   * it may run again. An unchanged one is not read on the path that checks a running
   * turn: on a slow disk that read could outlast the check's deadline, and anything
   * written to the file would already have changed its size or change times. */
  private async digest(executable:string, identity:string, signal:AbortSignal){
    const known = this.binary
    if (known?.identity === identity) {
      // The known digest is served at once whether or not a re-read is due.
      if (!known.recheck && performance.now() - known.checked >= binaryRecheck) {
        // Bytes that differ under the same identity are no longer the verified
        // program: forget them, so the next check reads and compares.
        const current = known
        current.recheck = this.readDigest(executable, new AbortController().signal).then(digest => {
          if (this.binary !== current) return
          if (digest === current.digest) current.checked = performance.now()
          else this.binary = undefined
        }, () => undefined).finally(() => { current.recheck = undefined })
      }
      return known.digest
    }
    const digest = await this.readDigest(executable, signal)
    this.binary = { identity, checked: performance.now(), digest }
    return digest
  }
  private async readDigest(executable:string, signal:AbortSignal){
    const binaryHash = createHash('sha256')
    for await (const bytes of createReadStream(executable)) { signal.throwIfAborted(); binaryHash.update(bytes) }
    return binaryHash.digest('hex')
  }
}
