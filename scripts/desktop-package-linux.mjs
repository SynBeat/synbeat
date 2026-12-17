import { releaseBase, version } from './desktop-version.mjs'
// Build the Hub desktop client without copying a host executable or device runtime.
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { chmod, copyFile, cp, mkdir, mkdtemp, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'

const repo = fileURLToPath(new URL('../', import.meta.url))
const desktop = join(repo, 'packages/desktop')
const require = createRequire(join(desktop, 'package.json'))
const { values } = parseArgs({ options: { arch: { type: 'string', default: process.arch } } })
const debArch = { x64: 'amd64', arm64: 'arm64' }[values.arch]
if (!['x64','arm64'].includes(values.arch)) throw new Error('Use --arch=x64 or --arch=arm64.')
const electron = require('electron/package.json').version
const filename = `electron-v${electron}-linux-${values.arch}.zip`
const expected = require('electron/checksums.json')[filename]
if (!/^[a-f0-9]{64}$/.test(expected)) throw new Error('Missing pinned Electron checksum.')
const output = join(repo, 'dist/desktop')
await mkdir(output, { recursive: true })
const stage = await mkdtemp(join(output, 'linux-'))
const root = join(stage, 'root'), install = join(root, 'opt/synbeat')
const packageName = `synbeat_${version}_${debArch}.deb`
function run(program, args, cwd = repo) {
  const result = spawnSync(program, args, { cwd, stdio: 'inherit' })
  if (result.error || result.status !== 0) throw new Error(`${program} failed: ${result.error?.message || result.signal || result.status}`)
}
async function digest(path) {
  const hash = createHash('sha256')
  for await (const bytes of createReadStream(path)) hash.update(bytes)
  return hash.digest('hex')
}
async function put(relativePath, bytes) {
  const path = join(root, relativePath)
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, bytes, { mode: 0o644 })
}
try {
  const cache = join(repo, 'dist/desktop-cache')
  await mkdir(cache, { recursive: true })
  const archive = join(cache, filename)
  if (await digest(archive).catch(error => { if (error.code !== 'ENOENT') throw error }) !== expected) {
    const download = join(stage, filename)
    run('curl', ['--fail', '--location', '--retry', '2', '--output', download, `https://github.com/electron/electron/releases/download/v${electron}/${filename}`])
    if (await digest(download) !== expected) throw new Error('Electron archive checksum mismatch.')
    await rename(download, archive)
  }
  for (const name of ['types', 'local-workspace', 'team']) run('pnpm', ['--filter', `@synbeat/${name}`, 'build'])
  run(process.execPath, ['build.mjs', '--linux'], desktop)
  await mkdir(install, { recursive: true })
  run('unzip', ['-q', archive, '-d', install])
  await rename(join(install, 'electron'), join(install, 'synbeat'))
  // dpkg installs the official sandbox helper as root. Keep Chromium sandboxing enabled.
  await chmod(join(install, 'chrome-sandbox'), 0o4755)
  const app = join(install, 'resources/app')
  await rm(join(install, 'resources/default_app.asar'), { force: true })
  await cp(join(repo, 'dist/linux-client'), join(app, 'dist'), { recursive: true })
  await writeFile(join(app, 'package.json'), JSON.stringify({name:'synbeat',productName:'SynBeat',version,releaseBase,private:true,main:'dist/main.cjs'}))
  await put('usr/share/doc/synbeat/ws-LICENSE', await readFile(join(dirname(require.resolve('ws/package.json')), 'LICENSE')))
  await copyFile(join(desktop,'trusted-hubs.json'),join(app,'trusted-hubs.json')).catch(error=>{if(error.code!=='ENOENT')throw error})
  await mkdir(join(root,'usr/bin'), { recursive: true })
  await symlink('/opt/synbeat/synbeat', join(root,'usr/bin/synbeat'))
  await put('usr/share/applications/synbeat.desktop', `[Desktop Entry]
Type=Application
Name=SynBeat
Name[zh_CN]=即应 SynBeat
Exec=/opt/synbeat/synbeat
Icon=synbeat
Terminal=false
Categories=Network;Office;
StartupWMClass=synbeat
`)
  await put('usr/share/icons/hicolor/512x512/apps/synbeat.png', await readFile(join(app,'dist/team/icons/synbeat-512.png')))
  await put('DEBIAN/control', `Package: synbeat
Version: ${version}
Architecture: ${debArch}
Maintainer: SynBeat Team
Section: net
Priority: optional
Depends: libc6, libgtk-3-0 | libgtk-3-0t64, libnss3, libnspr4, libatk-bridge2.0-0, libatspi2.0-0, libcups2, libdrm2, libxkbcommon0, libxcomposite1, libxdamage1, libxfixes3, libxrandr2, libgbm1, libasound2t64 | libasound2, ca-certificates
Description: SynBeat Hub desktop client for conversations and cloud execution
`)
  const args = ['--build','--root-owner-group','-Zxz','-z3','--threads-max=2','root',packageName]
  if (!spawnSync('dpkg-deb', ['--version'], {stdio:'ignore'}).error) run('dpkg-deb', args, stage)
  else if (process.platform === 'darwin') {
    run('docker', ['run','--rm','--network=none','--read-only','--cap-drop=ALL','--security-opt=no-new-privileges',
      '--user', `${process.getuid()}:${process.getgid()}`, '--tmpfs','/tmp','--mount',`type=bind,src=${stage},dst=/build`,
      '-w','/build','node:22-bookworm-slim','dpkg-deb',...args])
  } else throw new Error('Install dpkg-deb to build a Debian package.')
  await rename(join(stage, packageName), join(output, packageName))
  console.log(join(output, packageName))
} finally {
  await rm(stage, { recursive: true, force: true })
}
