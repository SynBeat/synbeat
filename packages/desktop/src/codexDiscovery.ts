import { SharedCheck } from './sharedCheck.js'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { constants } from 'node:fs'
import { access, readdir, open, readFile, realpath, stat } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, resolve } from 'node:path'

export type CodexInstallation = { kind: 'found'; executable: string; source?: 'desktop' | 'manual' | 'npm' | 'cli' } | { issue?:'timeout'; kind: 'not_found' | 'launcher_only' | 'unverified' | 'configured_missing' }

async function candidateFile(path:string){
  try {
    const canonical = await realpath(path)
    if ((await stat(canonical)).isFile()) return canonical
  } catch { /* Most PATH entries do not contain this tool. */ }
}

/** Check native file headers: never execute a PATH shell script to discover its target. */
export async function nativeExecutable(path: string, platform: NodeJS.Platform): Promise<string | undefined> {
  const file=await candidateFile(path)
  return file&&readNativeHeader(file,platform)
}
async function readNativeHeader(canonical:string,platform:NodeJS.Platform){
  try {
    await access(canonical, process.platform === 'win32' ? constants.F_OK : constants.X_OK)
    const file = await open(canonical, 'r')
    try {
      const header = Buffer.alloc(4)
      if ((await file.read(header, 0, 4, 0)).bytesRead !== 4) return
      const magic = header.toString('hex')
      if (platform === 'win32' && header.subarray(0, 2).toString() === 'MZ'
        || platform === 'linux' && magic === '7f454c46'
        || platform === 'darwin' && ['feedface', 'feedfacf', 'cefaedfe', 'cffaedfe', 'cafebabe', 'bebafeca', 'cafebabf', 'bfbafeca'].includes(magic)) return canonical
    } finally { await file.close() }
  } catch { /* Missing/unreadable candidates are not installations. */ }
}

/** Resolve the native payload of the official npm package without running its launcher. */
async function npmExecutable(manifest: string, platform: NodeJS.Platform, arch: string) {
  try {
    if ((await stat(manifest)).size > 64 * 1024) return
    const metadata = JSON.parse(await readFile(manifest, 'utf8')) as { name?: string }
    if (metadata.name !== '@openai/codex') return
    const cpu = arch === 'x64' ? 'x86_64' : arch === 'arm64' ? 'aarch64' : undefined
    const target = platform === 'win32' ? 'pc-windows-msvc' : platform === 'darwin' ? 'apple-darwin' : platform === 'linux' ? 'unknown-linux-musl' : undefined
    if (!cpu || !target) return
    const roots = [join(dirname(manifest), 'vendor')]
    try {
      const dependency = createRequire(manifest).resolve(`@openai/codex-${platform}-${arch}/package.json`)
      roots.unshift(join(dirname(dependency), 'vendor'))
    } catch { /* Older releases ship vendor/ in the main package. */ }
    for (const root of roots) for (const layout of ['bin', 'codex']) {
      const executable = await nativeExecutable(join(root, `${cpu}-${target}`, layout, platform === 'win32' ? 'codex.exe' : 'codex'), platform)
      if (executable) return executable
    }
  } catch { /* Unknown launcher layouts stay unverified. */ }
}


const run = promisify(execFile)
const verification = { windowsHide: true, maxBuffer: 16384 }
/** How long a positive publisher verification is trusted for an unchanged file. The key
 * already holds the file's size and change times, so an edited binary is a different key
 * and is verified again. The clock only decides when the same bytes are read once more:
 * a message sent after a few idle minutes must not wait for that read, which on Windows
 * is a signature check of the whole executable. */
export const signatureTrust = { fresh: 10 * 60_000, valid: 60 * 60_000 } as const
export function signatureVerdict(age: number): 'valid' | 'refresh' | 'verify' {
  if (age < signatureTrust.fresh) return 'valid'
  return age < signatureTrust.valid ? 'refresh' : 'verify'
}
// A changed file or a failed refresh blocks immediately, and an expired result must
// never authorize a launch.
const verified = new Map<string, number>()
const signatureKey=(file:string,vendor:string,platform:string,info:import('node:fs').BigIntStats)=>
  JSON.stringify([file,vendor,platform,...[info.dev,info.ino,info.size,info.ctimeNs,info.mtimeNs].map(String)])
const verifying = new Map<string, SharedCheck<boolean>>()
export async function trusted(file: string, platform: NodeJS.Platform, vendor: 'openai' | 'anthropic' = 'openai', signal?:AbortSignal) {
  signal?.throwIfAborted()
  try {
    const info = await stat(file, { bigint: true })
    const key = signatureKey(file,vendor,platform,info)
    const at = verified.get(key)
    const verdict = signatureVerdict(at === undefined ? Infinity : performance.now() - at)
    if (verdict === 'valid') return true
    let check = verifying.get(key)
    signal?.throwIfAborted()
    if (!check||check.cancelled) {
      const job=new SharedCheck(abort=>verifyPublisher(file,platform,vendor,key,abort))
      verifying.set(key,job)
      const cleanup=()=>{if(verifying.get(key)===job)verifying.delete(key)}
      void job.result.then(cleanup,cleanup)
      check=job
    }
    // Refresh while the current signature is still valid.
    if(verdict==='refresh'){void check.join().catch(()=>undefined);return true}
    return await check.join(signal)
  } catch(error) {
    signal?.throwIfAborted()
    if(error instanceof Error&&error.name==='TimeoutError')throw error
    return false
  }
}

async function verifyPublisher(file:string,platform:NodeJS.Platform,vendor:'openai'|'anthropic',key:string,abort:AbortSignal) {
  const deadline=AbortSignal.timeout(platform==='win32'?45_000:20_000)
  const signal=AbortSignal.any([deadline,abort])
  try {
    if (platform === 'darwin') {
      // Check the actual CLI, not just its parent app. Never clear quarantine.
      const bundle = file.match(/^(.+\.app)\/Contents\/Resources\/codex$/)?.[1]
      const publisher = vendor === 'anthropic' ? 'anchor apple generic and certificate leaf[subject.OU] = "Q6L2SF6YDW"' : 'anchor apple generic and certificate leaf[subject.OU] = "2DC432GLL2"'
      // Embedded tools use the enclosing application's notarization ticket.
      await run('/usr/bin/codesign', ['--verify', '--strict', '-R=' + publisher + (bundle ? '' : ' and notarized'), file], {...verification,signal})
      if (bundle) await run('/usr/sbin/spctl', ['--assess', '--type', 'execute', bundle], {...verification,signal})
    }
    if (platform === 'win32') {
      const ps = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
      // The path is data, never PowerShell source.
      const allowed = vendor === 'anthropic' ? "@('Anthropic, PBC','Anthropic PBC')" : "@('OpenAI OpCo, LLC','OpenAI, L.L.C.','OpenAI, LLC')"
      const script = "$ErrorActionPreference = 'Stop'; $s = Microsoft.PowerShell.Security\\Get-AuthenticodeSignature -LiteralPath $env:SYNBEAT_VERIFY_FILE; if ($s.Status -ne 'Valid' -or $s.SignerCertificate.GetNameInfo('SimpleName', $false) -notin " + allowed + ") { exit 1 }"
      await run(ps, ['-NoProfile', '-NonInteractive', '-Command', script], {
        ...verification, signal, env: { ...process.env, PSModulePath: join(dirname(ps), "Modules"), SYNBEAT_VERIFY_FILE: file },
      })
    }
    if (!verified.has(key)&&verified.size>=8) verified.delete(verified.keys().next().value!)
    const after = await stat(file, { bigint: true })
    if (key !== signatureKey(file,vendor,platform,after)) throw Error('Executable changed during verification')
    signal.throwIfAborted()
    verified.set(key, performance.now())
    return true
  } catch {
    abort.throwIfAborted()
    verified.delete(key)
    deadline.throwIfAborted()
    return false
  }
}

async function windowsBins(root: string) {
  if (!isAbsolute(root)) return []
  const base = join(root, 'OpenAI', 'Codex', 'bin')
  const entries = await readdir(base, { withFileTypes: true }).catch(() => [])
  const bins = await Promise.all(entries.filter(e => e.isDirectory() && /^[a-f0-9]{16}$/i.test(e.name)).map(async e => {
    const dir = join(base, e.name)
    return { dir, modified: (await stat(join(dir, 'codex.exe')).catch(() => null))?.mtimeMs ?? 0 }
  }))
  return [base, ...bins.filter(b => b.modified).sort((a,b) => b.modified - a.modified).map(b => b.dir)]
}

export async function discoverCodex(input: {
  path?: string; home?: string; cwd?: string; platform?: NodeJS.Platform; arch?: string; executable?: string
  signal?:AbortSignal; localAppData?: string; verify?: typeof trusted
} = {}): Promise<CodexInstallation> {
  const platform = input.platform ?? process.platform, arch = input.arch ?? process.arch
  const verify = input.verify ?? trusted
  const seen = new Set<string>()
  let blocked = false, launcher = false
  async function accept(file: string, source: 'desktop' | 'manual' | 'npm' | 'cli'): Promise<CodexInstallation | undefined> {
    if (seen.has(file)) return
    seen.add(file)
    try {
      if (await verify(file, platform,'openai',input.signal)) return { kind: 'found', executable: file, source }
    } catch(error) {
      input.signal?.throwIfAborted()
      if(error instanceof Error&&error.name==='TimeoutError')return {kind:'unverified',issue:'timeout'}
      throw error
    }
    blocked = true
  }
  if (input.executable !== undefined) {
    const file = isAbsolute(input.executable) ? await nativeExecutable(input.executable, platform) : undefined
    if (!file) return { kind: 'configured_missing' }
    return await accept(file, 'manual') ?? { kind: 'unverified' }
  }
  const home = input.home ?? homedir(), cwd = resolve(input.cwd ?? process.cwd())
  const path = input.path ?? Object.entries(process.env).find(([key]) => key.toLowerCase() === 'path')?.[1] ?? ''
  const desktop = platform === 'win32' ? await windowsBins(input.localAppData ?? (input.path === undefined ? process.env.LOCALAPPDATA ?? '' : ''))
    : platform === 'darwin' && (input.path === undefined || input.home !== undefined)
      ? [join(home, 'Applications/Codex.app/Contents/Resources'), '/Applications/Codex.app/Contents/Resources'] : []
  const extra = input.path !== undefined ? [] : platform === 'win32'
    ? [join(home, '.local', 'bin'), join(process.env.APPDATA ?? '', 'npm')]
    : [join(home, '.local', 'bin'), join(home, '.cargo', 'bin'), '/opt/homebrew/bin', '/usr/local/bin']
  for (const entry of new Set([...path.split(platform === 'win32' ? ';' : ':'), ...desktop, ...extra])) {
    input.signal?.throwIfAborted()
    const directory = entry.replace(/^"(.*)"$/, '$1')
    if (!isAbsolute(directory) || resolve(directory) === cwd) continue
    const names = platform === 'win32' ? ['codex.exe', 'codex.cmd', 'codex.ps1'] : ['codex']
    for (const name of names) {
      // Resolve a missing entry once. Keep the exact PATH order and verify
      // every real candidate, even when an earlier launch used another file.
      const canonical = await candidateFile(join(directory,name))
      if(!canonical)continue
      const executable = await readNativeHeader(canonical, platform)
      if (executable) {
        const result = await accept(executable, desktop.includes(directory) ? 'desktop' : 'cli')
        if (result) return result
        continue
      }
      launcher = true
      const manifest = platform === 'win32' ? join(directory, 'node_modules', '@openai', 'codex', 'package.json') : join(dirname(canonical), '..', 'package.json')
      const payload = await npmExecutable(manifest, platform, arch)
      if (payload) {
        const result = await accept(payload, 'npm')
        if (result) return result
      }
    }
  }
  return { kind: blocked ? 'unverified' : launcher ? 'launcher_only' : 'not_found' }
}

let selectedBinary: string | undefined
export function setCodexSelection(path?: string) { selectedBinary = path }
export function currentCodex(signal?:AbortSignal) {
  return discoverCodex({ signal, executable: process.env.SYNBEAT_CODEX_BINARY ?? selectedBinary })
}
