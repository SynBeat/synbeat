import { constants } from 'node:fs'
import { access, open, readFile, realpath, stat } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, resolve } from 'node:path'

export type CodexInstallation = { kind: 'found'; executable: string } | { kind: 'not_found' | 'launcher_only' }

/** Check native file headers: never execute a PATH shell script to discover its target. */
async function nativeExecutable(path: string, platform: NodeJS.Platform): Promise<string | undefined> {
  try {
    const canonical = await realpath(path)
    if (!(await stat(canonical)).isFile()) return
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

export async function discoverCodex(input: {
  path?: string; home?: string; cwd?: string; platform?: NodeJS.Platform; arch?: string; executable?: string
} = {}): Promise<CodexInstallation> {
  const platform = input.platform ?? process.platform, arch = input.arch ?? process.arch
  // An explicitly configured binary is authoritative; never silently use another install.
  if (input.executable !== undefined) {
    const executable = isAbsolute(input.executable) ? await nativeExecutable(input.executable, platform) : undefined
    return executable ? { kind: 'found', executable } : { kind: 'not_found' }
  }
  const home = input.home ?? homedir(), cwd = resolve(input.cwd ?? process.cwd())
  const path = input.path ?? Object.entries(process.env).find(([key]) => key.toLowerCase() === 'path')?.[1] ?? ''
  const extra = platform === 'win32' || input.path !== undefined ? [] : [join(home, '.local', 'bin'), join(home, '.cargo', 'bin'), '/opt/homebrew/bin', '/usr/local/bin']
  let launcher = false
  for (const entry of new Set([...path.split(platform === 'win32' ? ';' : ':'), ...extra])) {
    const directory = entry.replace(/^"(.*)"$/, '$1')
    // Do not let relative PATH entries or the launch directory select project programs.
    if (!isAbsolute(directory) || resolve(directory) === cwd) continue
    const names = platform === 'win32' ? ['codex.exe', 'codex.cmd', 'codex.ps1'] : ['codex']
    for (const name of names) {
      const candidate = join(directory, name)
      const executable = await nativeExecutable(candidate, platform)
      if (executable) return { kind: 'found', executable }
      let canonical: string
      try { canonical = await realpath(candidate); if (!(await stat(canonical)).isFile()) continue } catch { continue }
      launcher = true
      const manifests = platform === 'win32'
        ? [join(directory, 'node_modules', '@openai', 'codex', 'package.json')]
        : [join(dirname(canonical), '..', 'package.json')]
      for (const manifest of manifests) {
        const payload = await npmExecutable(manifest, platform, arch)
        if (payload) return { kind: 'found', executable: payload }
      }
    }
  }
  return { kind: launcher ? 'launcher_only' : 'not_found' }
}
