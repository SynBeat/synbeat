import { execFile, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { readFile, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { promisify } from 'node:util'
import { canonicalJson } from '@synbeat/security'
import { currentCodex } from './codexDiscovery.js'
import { CodexSetupClient } from './codexProbe.js'

const hash = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex')
const object = (value: unknown): value is Record<string, unknown> => Boolean(value && typeof value === 'object' && !Array.isArray(value))
/** Native account/config remain in CODEX_HOME. Only fingerprints and model selection leave this host object. */
export class CodexNativeInstallation {
  private binary?: { identity:string; checked:number; digest:string }
  private cache?: { fingerprint: string; checked: number; executable: string; runtimeVersion: string; binaryDigest: string; nativeModelId: string; credentialGeneration: number; configurationDigest: string }
  readonly cwd = homedir()
  readonly env: Record<string, string>
  constructor() {
    const home = process.env.CODEX_HOME || join(homedir(), '.codex')
    if (!isAbsolute(home)) throw new Error('Codex home must be absolute.')
    this.env = { CODEX_HOME: home, HOME: homedir() }
    for (const [key, value] of Object.entries(process.env)) if (value && ['path', 'systemroot', 'windir', 'userprofile', 'appdata', 'localappdata', 'tmp', 'temp', 'tmpdir', 'lang', 'https_proxy', 'http_proxy', 'all_proxy', 'no_proxy'].includes(key.toLowerCase())) this.env[key] = value
  }
  async inspect(signal: AbortSignal, running = false) {
    signal.throwIfAborted()
    // Pin the resolved binary during the turn. Stat and hash configuration on
    // every check. A new turn always rediscovers the selected executable.
    const installation = running && this.cache ? { kind: 'found' as const, executable: this.cache.executable } : await currentCodex(signal)
    if (installation.kind !== 'found') throw new Error('请先安装本机 Codex。')
    const info = await stat(installation.executable, { bigint:true })
    const identity = JSON.stringify([installation.executable, info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].map(String))
    const digestFile = async (name: string) => {
      try { return hash(await readFile(join(this.env.CODEX_HOME, name))) }
      catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 'absent'; throw error }
    }
    const [config, auth] = await Promise.all([digestFile('config.toml'), digestFile('auth.json')])
    const fingerprint = hash(JSON.stringify([identity, config, auth]))
    // A signed, running turn already owns its app-server. Do not launch another
    // one on the watchdog path. Keychain-only accounts still need a live probe.
    if (running && this.cache && this.cache.fingerprint !== fingerprint) throw new Error('Codex files changed during execution.')
    if (this.cache?.fingerprint === fingerprint && ((running && auth !== 'absent') || Date.now() - this.cache.checked < (running ? 30000 : auth === 'absent' ? 10000 : 45000))) return this.cache
    const lifetime = AbortSignal.any([signal, AbortSignal.timeout(8000)])
    const child = spawn(installation.executable, ['app-server', '--listen', 'stdio://'], { cwd: this.cwd, env: this.env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] })
    const client = new CodexSetupClient(child, lifetime)
    try {
      await client.request('initialize', { clientInfo: { name: 'synbeat_native_configuration', version: '0.1.0' }, capabilities: { experimentalApi: true } })
      client.initialized()
      const [{account,read,model},version,binaryDigest] = await Promise.all([
        (async()=>{
          const account = await client.request('account/read', { refreshToken: false })
          if (!object(account) || account.requiresOpenaiAuth !== false && !object(account.account)) throw new Error('请先登录本机 Codex。')
          const read = await client.request('config/read', { includeLayers: false })
          if (!object(read) || !object(read.config)) throw new Error('无法读取 Codex 的原生配置。')
          let model = typeof read.config.model === 'string' ? read.config.model : ''
          if (!model) {
            const list = await client.request('model/list', { limit: 100 })
            const selected = object(list) && Array.isArray(list.data) && list.data.find(item => object(item) && item.isDefault === true)
            if (object(selected) && typeof selected.model === 'string') model = selected.model
          }
          if (!model || model.length > 256) throw new Error('请先在 Codex 中选择可用模型。')
          return {account,read,model}
        })(),
        (async()=>{
          const version = (await promisify(execFile)(installation.executable, ['--version'], { cwd: this.cwd, env: this.env, windowsHide: true, signal: lifetime, timeout: 5000 })).stdout.trim().replace(/^codex-cli /, '')
          return version
        })(),
        (async()=>{
          // Match the publisher verification window. Account/config checks keep their own shorter TTL.
          if (this.binary?.identity !== identity || performance.now() - this.binary.checked >= 60_000) {
            const binaryHash = createHash('sha256')
            for await (const bytes of createReadStream(installation.executable)) { lifetime.throwIfAborted(); binaryHash.update(bytes) }
            this.binary = { identity, checked: performance.now(), digest: binaryHash.digest('hex') }
          }
          return this.binary.digest
        })(),
      ])
      const credential = hash(canonicalJson([auth, account.account ?? null, account.requiresOpenaiAuth ?? null]))
      this.cache = { fingerprint, checked: Date.now(), executable: installation.executable, runtimeVersion: version, binaryDigest, nativeModelId: model,
        credentialGeneration: parseInt(credential.slice(0, 12), 16) + 1, configurationDigest: hash(canonicalJson(read.config)) }
      lifetime.throwIfAborted()
      return this.cache
    } finally { await client.close() }
  }
}
