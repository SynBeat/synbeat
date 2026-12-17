import { releaseBase, version } from './desktop-version.mjs'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { cp, mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { copyWindowsDesktopDependencies } from './desktop-windows-dependencies.mjs'
import { inventoryWindowsRuntime } from './windows-runtime-inventory.mjs'

if (process.platform !== 'win32' || process.arch !== 'x64') throw new Error('Build the Windows preview on Windows x64.')
const repo = fileURLToPath(new URL('..', import.meta.url)), desktop = join(repo, 'packages/desktop')
const pins = JSON.parse(await readFile(join(desktop, 'runtime-pins.json'), 'utf8')), pin = pins.node['win32-x64']
if (!pin) throw new Error('Missing pinned Windows Node distribution.')
const require = createRequire(join(desktop, 'package.json'))
const destination = join(repo, 'dist/desktop')
const outputName = process.argv.find(arg => arg.startsWith('--output-name='))?.slice('--output-name='.length) || 'SynBeat Windows x64'
if (!/^SynBeat [\w .-]+$/.test(outputName)) throw new Error('Invalid Windows package name.')
const app = join(destination, outputName)
await mkdir(destination, { recursive: true })
const stage = await mkdtemp(join(destination, 'windows-stage-')), staged = join(stage, 'SynBeat Windows x64')
const run = (exe, args) => { const result = spawnSync(exe, args, { encoding: 'utf8', windowsHide: true }); if (result.status !== 0) throw new Error(`Packaging command failed: ${exe}: ${result.stderr || result.error}`); return result.stdout }
const digest = async path => { const hash = createHash('sha256'); for await (const chunk of createReadStream(path)) hash.update(chunk); return hash.digest('hex') }
try {
  const cache = join(repo, 'dist/desktop-cache'); await mkdir(cache, { recursive: true })
  const archive = join(cache, pin.archive)
  if (await digest(archive).catch(() => undefined) !== pin.sha256) {
    const response = await fetch(`https://nodejs.org/dist/v${pins.node.version}/${pin.archive}`, { redirect: 'error', signal: AbortSignal.timeout(120000) })
    if (!response.ok) throw new Error('Official Windows Node download failed.')
    const chunks = []; let size = 0
    for await (const chunk of response.body) { size += chunk.length; if (size > 100 * 1024 * 1024) throw new Error('Node archive exceeds size limit.'); chunks.push(chunk) }
    const bytes = Buffer.concat(chunks)
    if (createHash('sha256').update(bytes).digest('hex') !== pin.sha256) throw new Error('Windows Node archive checksum mismatch.')
    await writeFile(archive, bytes)
  }
  await cp(dirname(require('electron')), staged, { recursive: true, dereference: true })
  const resources = join(staged, 'resources'), runtime = join(resources, 'team-runtime'), source = join(resources, 'app')
  await rm(join(resources, 'default_app.asar'), { force: true }); await mkdir(join(runtime, 'bin'), { recursive: true })
  const powershell = join(process.env.SystemRoot || 'C:\\Windows', 'System32/WindowsPowerShell/v1.0/powershell.exe')
  // Paths come from this builder, quoted as PowerShell literals; never user/Agent input.
  const literal = value => "'" + value.replaceAll("'", "''") + "'"
  // Avoid loading a PowerShell 7 Archive module through an inherited PSModulePath
  // in Windows PowerShell 5.1, whose .NET lacks its three-argument ZIP overload.
  run(powershell, ['-NoProfile', '-NonInteractive', '-Command', `$ErrorActionPreference='Stop'; Add-Type -AssemblyName System.IO.Compression.FileSystem; [System.IO.Compression.ZipFile]::ExtractToDirectory(${literal(archive)}, ${literal(join(stage, 'node'))})`])
  const nodeSource = join(stage, 'node', pin.archive.replace(/\.zip$/, ''))
  await cp(join(nodeSource, 'node.exe'), join(runtime, 'bin/node.exe'))
  await mkdir(join(runtime, 'licenses'), { recursive: true }); await cp(join(nodeSource, 'LICENSE'), join(runtime, 'licenses/Node-LICENSE'))
  const identity = JSON.parse(run(join(runtime, 'bin/node.exe'), ['-p', 'JSON.stringify({version:process.versions.node,platform:process.platform,arch:process.arch})']))
  if (identity.version !== pins.node.version || identity.platform !== 'win32' || identity.arch !== 'x64') throw new Error('Bundled Node identity mismatch.')
  const graph = await copyWindowsDesktopDependencies(repo, runtime)
  await writeFile(join(runtime, 'package.json'), JSON.stringify({ private: true, type: 'module' }))
  await writeFile(join(runtime, 'packages.json'), JSON.stringify(graph, null, 2))
  await mkdir(source, { recursive: true }); await cp(join(desktop, 'dist'), join(source, 'dist'), { recursive: true })
  await writeFile(join(source, 'package.json'), JSON.stringify({ name: 'synbeat', version, releaseBase, main: 'dist/main.cjs', private: true }))
  await cp(join(desktop,'trusted-hubs.json'),join(source,'trusted-hubs.json')).catch(error=>{if(error.code!=='ENOENT')throw error})
  // Node's ancestor resolution finds resources/node_modules; no absolute junctions.
  await mkdir(join(resources, 'node_modules'), { recursive: true })
  for (const name of ['@synbeat/local-workspace', '@synbeat/local-runtime', 'ws', 'fflate']) {
    await mkdir(dirname(join(resources, 'node_modules', name)), { recursive: true })
    await cp(join(runtime, 'node_modules', name), join(resources, 'node_modules', name), { recursive: true })
  }
  // The host dependencies also need their common workspace dependencies.
  for (const name of ['@synbeat/types', '@synbeat/security']) {
    await mkdir(dirname(join(resources, 'node_modules', name)), { recursive: true })
    await cp(join(runtime, 'node_modules', name), join(resources, 'node_modules', name), { recursive: true })
  }
  // The Electron main process is CommonJS. Check its external dependencies using
  // Electron's own Node runtime before starting the GUI (where load errors open a modal).
  const hostCheck = spawnSync(join(staged, 'electron.exe'), ['-e', "for (const name of ['@synbeat/local-workspace','ws','fflate']) require(name)"], {
    cwd: source, env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, encoding: 'utf8', windowsHide: true,
  })
  if (hostCheck.status !== 0) throw new Error(`Packaged main-process dependency check failed: ${hostCheck.stderr || hostCheck.error}`)
  await rename(join(staged, 'electron.exe'), join(staged, 'SynBeat.exe'))
  run(powershell, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', join(repo, 'scripts/set-windows-app-icon.ps1'), '-Executable', join(staged, 'SynBeat.exe'), '-Icon', join(desktop, 'assets/SynBeat.ico')])
  const files = await inventoryWindowsRuntime(runtime)
  await writeFile(join(runtime, 'runtime-manifest.json'), JSON.stringify({ version: 1, channel: 'preview', platform: 'win32', arch: 'x64', harnesses: ['pi'], nodeVersion: pins.node.version, nodeArchiveSha256: pin.sha256, files, links: {} }, null, 2))
  // Verification with the same packaged code catches relocation/manifest mistakes before publication.
  const { verifyRuntimeBundle } = await import('../packages/desktop/dist/runtimeBundle.js')
  await verifyRuntimeBundle(runtime)
  if (resolve(app).startsWith(resolve(destination) + sep)) await rm(app, { recursive: true, force: true })
  else throw new Error('Unsafe package destination.')
  await rename(staged, app)
  console.log(JSON.stringify({ app, executable: join(app, 'SynBeat.exe'), platform: 'win32', arch: 'x64', harnesses: ['pi'], node: pins.node.version, signing: 'unsigned portable preview', packages: graph.packages.length }, null, 2))
} finally { await rm(stage, { recursive: true, force: true }) }
